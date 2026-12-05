/**
 * OAuth 令牌的自动续期调度。
 *
 * 三条触发路径共用同一份状态与去重：
 *   1. 定时器——应用开着就提前续，下次调用工具不会撞上过期；
 *   2. 面板轮询 / authView——打开 MCP 中心就地续期（用户「看一眼」也生效）；
 *   3. 调用工具前——兜底，保证这一次调用拿到的是有效令牌。
 *
 * 续期动作由调用方注入（`renew`），这里只管「该不该续 / 正在续 / 上次为什么失败」，
 * 因此可以脱离 Cordis 上下文单独测试。
 */
import { credentialFreshness, REFRESH_LEAD_MS } from './credentials.js';
import { errorText } from './util.js';

/** 定时扫描间隔。 */
export const REFRESH_TICK_MS = 60_000;
/** 续期成功后的冷却时间：避免 15s 轮询对短寿命令牌反复刷新。 */
export const REFRESH_COOLDOWN_MS = 60_000;
/** 续期失败后的重试间隔：refresh_token 被吊销时不要每次轮询都打一遍 token 端点。 */
export const REFRESH_RETRY_MS = 5 * 60_000;

export class AutoRefresher {
  /**
   * @param {object} options
   * @param {(serverName: string) => Promise<unknown>} options.renew - 续期动作（抛错表示失败）。
   * @param {number} [options.leadMs] - 提前续期窗口。
   * @param {number} [options.cooldownMs] - 成功后的冷却。
   * @param {number} [options.retryMs] - 失败后的重试间隔。
   * @param {() => number} [options.now] - 时钟（测试用）。
   * @param {object} [options.logger] - 日志器。
   */
  constructor(options = {}) {
    if (typeof options.renew !== 'function') throw new Error('AutoRefresher 需要 renew 回调');
    this.renew = options.renew;
    this.leadMs = options.leadMs ?? REFRESH_LEAD_MS;
    this.cooldownMs = options.cooldownMs ?? REFRESH_COOLDOWN_MS;
    this.retryMs = options.retryMs ?? REFRESH_RETRY_MS;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
    /** serverName → { state: 'refreshing'|'ok'|'failed', at, error? } */
    this.states = new Map();
    /** serverName → Promise<boolean>（同一服务的续期串行）。 */
    this.inflight = new Map();
  }

  /** 面板可见的状态（不含堆栈）。 */
  statusOf(serverName) {
    return this.states.get(serverName) ?? { state: 'idle' };
  }

  /** 手动换了凭据后清掉上次的续期结论（失败提示不该挂在新凭据上）。 */
  reset(serverName) {
    this.states.delete(serverName);
  }

  /** 这条凭据是否该续（OAuth + 有 refresh_token + 已进入窗口）。 */
  shouldRenew(credential) {
    const freshness = credentialFreshness(credential, { leadMs: this.leadMs, now: this.now() });
    return freshness.refreshable === true
      && (freshness.state === 'expiring' || freshness.state === 'expired');
  }

  /** 冷却期：续期中 / 刚成功 / 刚失败。 */
  cooling(serverName) {
    const last = this.states.get(serverName);
    if (last === undefined) return false;
    if (last.state === 'refreshing') return true;
    const wait = last.state === 'failed' ? this.retryMs : this.cooldownMs;
    return this.now() - (last.at ?? 0) < wait;
  }

  /**
   * 开始续期（幂等）：已在跑就复用同一个 promise。
   *
   * @param {string} serverName - 服务名。
   * @returns {Promise<boolean>} 是否续期成功。
   */
  start(serverName) {
    const running = this.inflight.get(serverName);
    if (running !== undefined) return running;
    this.states.set(serverName, { state: 'refreshing', at: this.now() });
    const run = (async () => {
      try {
        await this.renew(serverName);
        this.states.set(serverName, { state: 'ok', at: this.now() });
        return true;
      } catch (error) {
        const message = errorText(error);
        this.states.set(serverName, { state: 'failed', at: this.now(), error: message });
        this.logger?.warn?.(`[mcp-hub] ${serverName} 的令牌自动续期失败：${message}`);
        return false;
      } finally {
        this.inflight.delete(serverName);
      }
    })();
    this.inflight.set(serverName, run);
    return run;
  }

  /** 等待一次续期（已在跑就等它）。 */
  async run(serverName) {
    return this.inflight.get(serverName) ?? this.start(serverName);
  }

  /**
   * 后台续期：面板/轮询路径用，立即返回当前状态。
   *
   * @param {string} serverName - 服务名。
   * @param {object} credential - 当前凭据。
   * @returns {{state: string, at?: number, error?: string}} 当前状态。
   */
  ensure(serverName, credential) {
    if (!this.shouldRenew(credential)) return this.statusOf(serverName);
    if (!this.inflight.has(serverName) && !this.cooling(serverName)) {
      void this.start(serverName);
    }
    return this.statusOf(serverName);
  }

  /**
   * 串行扫描一批服务，把到期的都续掉（定时器 / 启动时用）。
   *
   * @param {Array<{serverName: string, credential: object}>} entries - 候选。
   * @returns {Promise<number>} 成功续期的数量。
   */
  async sweep(entries = []) {
    let renewed = 0;
    for (const entry of entries) {
      if (!this.shouldRenew(entry.credential)) continue;
      if (!this.inflight.has(entry.serverName) && this.cooling(entry.serverName)) continue;
      if (await this.run(entry.serverName)) renewed += 1;
    }
    return renewed;
  }
}
