import { Database } from 'bun:sqlite';
import type { CollectionStore } from './collections';
import type { WorkspacePaths } from './store';

export type JobSchedule =
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'daily'; time: string }
  | { kind: 'monthly'; day: number; time: string }
  | { kind: 'once'; runAt: number };

export type JobStatus = 'pending_approval' | 'active' | 'paused' | 'circuit_broken';
export type JobActionKind = 'notify' | 'brain_prompt';

export interface ScheduledJob {
  id: string;
  title: string;
  description?: string;
  actionKind: JobActionKind;
  prompt?: string;
  notifyText?: string;
  targetCollection?: string;
  agentId?: string | null;
  schedule: JobSchedule;
  status: JobStatus;
  timeoutSec: number;
  consecutiveFailures: number;
  lastError?: string | null;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobRunRecord {
  id: string;
  jobId: string;
  status: 'ok' | 'error' | 'timeout' | 'skipped';
  output?: string;
  error?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface CreateJobInput {
  title: string;
  description?: string;
  actionKind: JobActionKind;
  prompt?: string;
  notifyText?: string;
  targetCollection?: string;
  agentId?: string | null;
  schedule: JobSchedule;
  timeoutSec?: number;
}

export interface UpdateJobInput {
  title?: string;
  description?: string;
  actionKind?: JobActionKind;
  prompt?: string;
  notifyText?: string;
  targetCollection?: string | null;
  agentId?: string | null;
  schedule?: JobSchedule;
  timeoutSec?: number;
}

type JobRow = {
  id: string;
  title: string;
  description: string | null;
  action_kind: string;
  prompt: string | null;
  notify_text: string | null;
  target_collection: string | null;
  agent_id: string | null;
  schedule_json: string;
  status: string;
  timeout_sec: number;
  consecutive_failures: number;
  last_error: string | null;
  last_run_at: number | null;
  next_run_at: number | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
};

type RunRow = {
  id: string;
  job_id: string;
  status: string;
  output: string | null;
  error: string | null;
  started_at: number;
  finished_at: number;
  duration_ms: number;
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_CONSECUTIVE_FAILURES = 3;

function parseTimeHm(raw: string): { h: number; m: number } {
  const m = TIME_RE.exec(typeof raw === 'string' ? raw.trim() : '');
  if (!m) throw new Error(`时间格式必须为 HH:MM（如 08:00），收到：${String(raw)}`);
  return { h: Number(m[1]), m: Number(m[2]) };
}

export function validateSchedule(schedule: JobSchedule, actionKind: JobActionKind): JobSchedule {
  if (!schedule || typeof schedule !== 'object') throw new Error('定时计划不能为空');
  if (schedule.kind === 'interval') {
    const minInterval = actionKind === 'brain_prompt' ? 5 : 1;
    const mins = Number(schedule.everyMinutes);
    if (!Number.isFinite(mins) || mins < minInterval || mins > 43_200) {
      throw new Error(`间隔分钟数须在 ${minInterval}～43200 之间`);
    }
    return { kind: 'interval', everyMinutes: Math.round(mins) };
  }
  if (schedule.kind === 'daily') {
    const { h, m } = parseTimeHm(schedule.time);
    return { kind: 'daily', time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
  }
  if (schedule.kind === 'monthly') {
    const day = Math.floor(Number(schedule.day));
    if (!Number.isFinite(day) || day < 1 || day > 31) throw new Error('每月日期须在 1～31 之间');
    const { h, m } = parseTimeHm(schedule.time);
    return { kind: 'monthly', day, time: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
  }
  if (schedule.kind === 'once') {
    const ts = Number(schedule.runAt);
    if (!Number.isFinite(ts) || ts <= 0) throw new Error('一次性执行时间戳无效');
    return { kind: 'once', runAt: Math.floor(ts) };
  }
  throw new Error('不支持的定时计划类型');
}

export function computeNextRunAt(schedule: JobSchedule, fromMs = Date.now()): number | null {
  if (schedule.kind === 'interval') {
    return fromMs + schedule.everyMinutes * 60_000;
  }
  if (schedule.kind === 'once') {
    return schedule.runAt > fromMs ? schedule.runAt : fromMs + 1000;
  }
  if (schedule.kind === 'daily') {
    const { h, m } = parseTimeHm(schedule.time);
    const d = new Date(fromMs);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= fromMs) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (schedule.kind === 'monthly') {
    const { h, m } = parseTimeHm(schedule.time);
    const base = new Date(fromMs);
    const makeMonthDate = (year: number, month: number) => {
      const lastDay = new Date(year, month + 1, 0).getDate();
      const clampedDay = Math.min(schedule.day, lastDay);
      return new Date(year, month, clampedDay, h, m, 0, 0).getTime();
    };
    const thisMonth = makeMonthDate(base.getFullYear(), base.getMonth());
    if (thisMonth > fromMs) return thisMonth;
    return makeMonthDate(base.getFullYear(), base.getMonth() + 1);
  }
  return null;
}

function mapJob(r: JobRow): ScheduledJob {
  let schedule: JobSchedule = { kind: 'interval', everyMinutes: 60 };
  try { schedule = JSON.parse(r.schedule_json) as JobSchedule; } catch { /* fallback */ }
  const status: JobStatus =
    r.status === 'active' || r.status === 'paused' || r.status === 'circuit_broken'
      ? r.status
      : 'pending_approval';
  return {
    id: r.id,
    title: r.title,
    ...(r.description ? { description: r.description } : {}),
    actionKind: r.action_kind === 'brain_prompt' ? 'brain_prompt' : 'notify',
    ...(r.prompt ? { prompt: r.prompt } : {}),
    ...(r.notify_text ? { notifyText: r.notify_text } : {}),
    ...(r.target_collection ? { targetCollection: r.target_collection } : {}),
    ...(r.agent_id ? { agentId: r.agent_id } : {}),
    schedule,
    status,
    timeoutSec: r.timeout_sec,
    consecutiveFailures: r.consecutive_failures,
    lastError: r.last_error,
    lastRunAt: r.last_run_at ? new Date(r.last_run_at).toISOString() : null,
    nextRunAt: r.next_run_at ? new Date(r.next_run_at).toISOString() : null,
    approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function mapRun(r: RunRow): JobRunRecord {
  const status: JobRunRecord['status'] =
    r.status === 'ok' || r.status === 'timeout' || r.status === 'skipped' ? r.status : 'error';
  return {
    id: r.id,
    jobId: r.job_id,
    status,
    ...(r.output ? { output: r.output } : {}),
    ...(r.error ? { error: r.error } : {}),
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: new Date(r.finished_at).toISOString(),
    durationMs: r.duration_ms,
  };
}

export interface SchedulerDeps {
  collections?: CollectionStore;
  isChatBusy: () => boolean;
  runBrainPrompt: (opts: { job: ScheduledJob; signal: AbortSignal }) => Promise<string>;
  broadcast: (event: Record<string, unknown>) => void;
  tickMs?: number;
}

export function createScheduler(paths: WorkspacePaths, deps: SchedulerDeps) {
  const db = new Database(paths.jobsDbPath, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      action_kind TEXT NOT NULL,
      prompt TEXT,
      notify_text TEXT,
      target_collection TEXT,
      agent_id TEXT,
      schedule_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_approval',
      timeout_sec INTEGER NOT NULL DEFAULT 90,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      last_run_at INTEGER,
      next_run_at INTEGER,
      approved_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status_next ON jobs(status, next_run_at);
    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      output TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_job_runs_job_started ON job_runs(job_id, started_at DESC);
  `);
  db.transaction(() => {
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(jobs)').all();
    if (!columns.some((column) => column.name === 'agent_id')) db.exec('ALTER TABLE jobs ADD COLUMN agent_id TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_agent ON jobs(agent_id)');
  }).immediate();

  const stmtList = db.prepare<JobRow, []>('SELECT * FROM jobs ORDER BY created_at DESC');
  const stmtGet = db.prepare<JobRow, [string]>('SELECT * FROM jobs WHERE id = ?');
  const stmtFindByAgent = db.prepare<JobRow, [string]>('SELECT * FROM jobs WHERE agent_id = ? ORDER BY created_at DESC');
  const stmtDue = db.prepare<JobRow, [number]>("SELECT * FROM jobs WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 1");
  const stmtInsert = db.prepare(
    'INSERT INTO jobs (id, title, description, action_kind, prompt, notify_text, target_collection, agent_id, schedule_json, status, timeout_sec, consecutive_failures, last_error, last_run_at, next_run_at, approved_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtUpdateState = db.prepare(
    'UPDATE jobs SET status = ?, consecutive_failures = ?, last_error = ?, last_run_at = ?, next_run_at = ?, approved_at = ?, updated_at = ? WHERE id = ?'
  );
  const stmtUpdateDef = db.prepare(
    'UPDATE jobs SET title = ?, description = ?, action_kind = ?, prompt = ?, notify_text = ?, target_collection = ?, agent_id = ?, schedule_json = ?, timeout_sec = ?, status = ?, approved_at = ?, next_run_at = ?, updated_at = ? WHERE id = ?'
  );
  const stmtDelete = db.prepare('DELETE FROM jobs WHERE id = ?');
  const stmtInsertRun = db.prepare(
    'INSERT INTO job_runs (id, job_id, status, output, error, started_at, finished_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const stmtPruneRuns = db.prepare(
    'DELETE FROM job_runs WHERE job_id = ? AND id NOT IN (SELECT id FROM job_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT 50)'
  );
  const stmtListRuns = db.prepare<RunRow, [string, number]>(
    'SELECT * FROM job_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?'
  );

  let timer: ReturnType<typeof setInterval> | null = null;
  let running: { jobId: string; abort: AbortController; interrupted: boolean } | null = null;
  let stopped = false;

  const get = (id: string): ScheduledJob | null => {
    const r = stmtGet.get(id);
    return r ? mapJob(r) : null;
  };

  const findByAgent = (agentId: string): ScheduledJob[] => stmtFindByAgent.all(agentId).map(mapJob);

  function normalizeAgentId(value: string | null | undefined): string | null {
    if (value == null) return null;
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value.trim())) {
      throw new Error('定时任务关联的 Bot ID 无效');
    }
    return value.trim();
  }

  function abortRunningJob(id: string): void {
    if (running?.jobId === id) {
      running.interrupted = true;
      running.abort.abort();
    }
  }

  function recordRun(jobId: string, status: JobRunRecord['status'], startedAt: number, finishedAt: number, output?: string, error?: string): JobRunRecord {
    const id = `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const durationMs = Math.max(0, finishedAt - startedAt);
    // A running task can finish after its job has been deleted or the scheduler has stopped.
    if (!stopped && stmtGet.get(jobId)) {
      stmtInsertRun.run(id, jobId, status, output ?? null, error ?? null, startedAt, finishedAt, durationMs);
      stmtPruneRuns.run(jobId, jobId);
    }
    return {
      id, jobId, status,
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(finishedAt).toISOString(),
      durationMs,
    };
  }

  function createJob(input: CreateJobInput): ScheduledJob {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 80) throw new Error('任务名称不能为空且不超过 80 字');
    const actionKind: JobActionKind = input.actionKind === 'brain_prompt' ? 'brain_prompt' : 'notify';
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const notifyText = typeof input.notifyText === 'string' ? input.notifyText.trim() : '';
    if (actionKind === 'brain_prompt' && !prompt) throw new Error('定时大脑任务必须提供明确指令');
    if (actionKind === 'notify' && !notifyText && !title) throw new Error('定时提醒必须提供提醒文案');

    const schedule = validateSchedule(input.schedule, actionKind);
    const timeoutSec = Math.max(10, Math.min(180, Math.floor(Number(input.timeoutSec ?? 90) || 90)));
    const targetCollection = typeof input.targetCollection === 'string' && input.targetCollection.trim()
      ? input.targetCollection.trim()
      : null;
    if (targetCollection && !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(targetCollection)) {
      throw new Error('目标数据集合名称非法');
    }

    const now = Date.now();
    const id = `job_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    // 铁律 1：任何新建定时任务必须默认为 pending_approval，未获人工明确授权绝不执行
    stmtInsert.run(
      id,
      title,
      input.description?.trim() || null,
      actionKind,
      prompt || null,
      notifyText || null,
      targetCollection,
      normalizeAgentId(input.agentId),
      JSON.stringify(schedule),
      'pending_approval',
      timeoutSec,
      0,
      null,
      null,
      null,
      null,
      now,
      now
    );
    const created = get(id)!;
    deps.broadcast({ type: 'job:updated', job: created });
    return created;
  }

  function updateJob(id: string, patch: UpdateJobInput): ScheduledJob | null {
    const curRow = stmtGet.get(id);
    if (!curRow) return null;
    const cur = mapJob(curRow);
    const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 80) : cur.title;
    const nextDesc = patch.description !== undefined ? (patch.description.trim() || null) : (cur.description ?? null);
    const nextKind: JobActionKind = patch.actionKind ?? cur.actionKind;
    const nextPrompt = patch.prompt !== undefined ? patch.prompt.trim() : (cur.prompt ?? '');
    const nextNotify = patch.notifyText !== undefined ? patch.notifyText.trim() : (cur.notifyText ?? '');
    const nextTarget = patch.targetCollection === null
      ? null
      : typeof patch.targetCollection === 'string'
        ? (patch.targetCollection.trim() || null)
        : (cur.targetCollection ?? null);
    if (nextTarget && !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(nextTarget)) {
      throw new Error('目标数据集合名称非法');
    }
    const nextAgentId = patch.agentId === undefined ? curRow.agent_id : normalizeAgentId(patch.agentId);
    const nextSchedule = patch.schedule ? validateSchedule(patch.schedule, nextKind) : validateSchedule(cur.schedule, nextKind);
    const nextTimeout = patch.timeoutSec !== undefined
      ? Math.max(10, Math.min(180, Math.floor(Number(patch.timeoutSec) || 90)))
      : cur.timeoutSec;
    if (nextKind === 'brain_prompt' && !nextPrompt) throw new Error('定时大脑任务必须提供明确指令');

    // 防调包铁律：修改执行周期、动作类型、指令或目标集合时，强制撤销既有授权回到待审批
    const sensitiveChanged =
      nextKind !== cur.actionKind ||
      nextPrompt !== (cur.prompt ?? '') ||
      nextTarget !== (cur.targetCollection ?? null) ||
      nextAgentId !== curRow.agent_id ||
      JSON.stringify(nextSchedule) !== JSON.stringify(cur.schedule);
    const nextStatus: JobStatus = sensitiveChanged ? 'pending_approval' : cur.status;
    const nextApprovedAt = sensitiveChanged ? null : curRow.approved_at;
    const nextRunAt = sensitiveChanged ? null : curRow.next_run_at;
    const now = Date.now();

    stmtUpdateDef.run(
      nextTitle,
      nextDesc,
      nextKind,
      nextPrompt || null,
      nextNotify || null,
      nextTarget,
      nextAgentId,
      JSON.stringify(nextSchedule),
      nextTimeout,
      nextStatus,
      nextApprovedAt,
      nextRunAt,
      now,
      id
    );
    if (sensitiveChanged) abortRunningJob(id);
    const updated = get(id)!;
    deps.broadcast({ type: 'job:updated', job: updated });
    return updated;
  }

  function approveJob(id: string): ScheduledJob | null {
    const row = stmtGet.get(id);
    if (!row) return null;
    const job = mapJob(row);
    const now = Date.now();
    const nextRunAt = computeNextRunAt(job.schedule, now);
    stmtUpdateState.run('active', 0, null, row.last_run_at, nextRunAt, now, now, id);
    const updated = get(id)!;
    deps.broadcast({ type: 'job:updated', job: updated });
    return updated;
  }

  function pauseJob(id: string): ScheduledJob | null {
    const row = stmtGet.get(id);
    if (!row) return null;
    const now = Date.now();
    stmtUpdateState.run('paused', row.consecutive_failures, row.last_error, row.last_run_at, null, row.approved_at, now, id);
    abortRunningJob(id);
    const updated = get(id)!;
    deps.broadcast({ type: 'job:updated', job: updated });
    return updated;
  }

  function revokeJob(id: string): ScheduledJob | null {
    const row = stmtGet.get(id);
    if (!row) return null;
    const now = Date.now();
    stmtUpdateState.run('pending_approval', 0, null, row.last_run_at, null, null, now, id);
    abortRunningJob(id);
    const updated = get(id)!;
    deps.broadcast({ type: 'job:updated', job: updated });
    return updated;
  }

  function deleteJob(id: string): boolean {
    abortRunningJob(id);
    const ok = stmtDelete.run(id).changes > 0;
    if (ok) deps.broadcast({ type: 'job:deleted', jobId: id });
    return ok;
  }

  function deleteByAgent(agentId: string): number {
    let deleted = 0;
    for (const job of findByAgent(agentId)) {
      if (deleteJob(job.id)) deleted += 1;
    }
    return deleted;
  }

  async function runJobNow(id: string, opts: { fromTick?: boolean } = {}): Promise<JobRunRecord> {
    const row = stmtGet.get(id);
    if (!row) throw new Error(`定时任务不存在：${id}`);
    const job = mapJob(row);

    // 铁律：未获明确授权（pending_approval）绝对不允许执行
    if (job.status === 'pending_approval' || row.approved_at === null) {
      throw new Error('该定时任务尚未获得用户明确授权，已拒绝执行');
    }
    if (opts.fromTick && job.status !== 'active') {
      const now = Date.now();
      return recordRun(id, 'skipped', now, now, undefined, `状态为 ${job.status}`);
    }
    // 铁律 2：全局单并发，且自动触发时如用户正在对话则礼让延后
    if (running) {
      const now = Date.now();
      return recordRun(id, 'skipped', now, now, undefined, '已有其他定时任务正在运行');
    }
    if (opts.fromTick && deps.isChatBusy()) {
      const now = Date.now();
      // 礼让用户当前对话：30 秒后再重试
      stmtUpdateState.run('active', row.consecutive_failures, row.last_error, row.last_run_at, now + 30_000, row.approved_at, now, id);
      return recordRun(id, 'skipped', now, now, undefined, '用户正在对话，已自动顺延');
    }

    const startedAt = Date.now();
    const abort = new AbortController();
    const activeRun = { jobId: id, abort, interrupted: false };
    running = activeRun;
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, job.timeoutSec * 1000);

    try {
      let output = '';
      if (job.actionKind === 'notify') {
        output = job.notifyText || job.title;
      } else {
        output = await deps.runBrainPrompt({ job, signal: abort.signal });
      }
      if (abort.signal.aborted) throw new Error('定时任务已取消');
      const finishedAt = Date.now();

      if (job.targetCollection && deps.collections) {
        try {
          deps.collections.insert(job.targetCollection, {
            jobId: job.id,
            title: job.title,
            output,
            ranAt: new Date(finishedAt).toISOString(),
          });
          deps.broadcast({ type: 'db:changed', collection: job.targetCollection });
        } catch {
          // 集合写入异常不阻断通知，记入运行输出
        }
      }

      const nextStatus: JobStatus = job.schedule.kind === 'once' ? 'paused' : (job.status === 'active' ? 'active' : job.status);
      const nextRunAt = nextStatus === 'active' ? computeNextRunAt(job.schedule, finishedAt) : null;
      stmtUpdateState.run(nextStatus, 0, null, finishedAt, nextRunAt, row.approved_at, finishedAt, id);

      const rec = recordRun(id, 'ok', startedAt, finishedAt, output.slice(0, 8000));
      const updated = get(id);
      if (updated) deps.broadcast({ type: 'job:updated', job: updated });
      deps.broadcast({
        type: 'job:notify',
        jobId: job.id,
        title: job.title,
        text: output.slice(0, 200) || `定时任务「${job.title}」已完成`,
        run: rec,
      });
      return rec;
    } catch (err) {
      const finishedAt = Date.now();
      if (stopped || activeRun.interrupted || !stmtGet.get(id)) {
        return recordRun(id, 'skipped', startedAt, finishedAt, undefined, '定时任务已取消');
      }
      const errMsg = timedOut ? `任务执行超过 ${job.timeoutSec} 秒已自动中止` : (err instanceof Error ? err.message : String(err));
      const nextFailures = row.consecutive_failures + 1;
      // 铁律 3：连续失败 3 次自动熔断暂停
      const tripped = nextFailures >= MAX_CONSECUTIVE_FAILURES;
      const nextStatus: JobStatus = tripped ? 'circuit_broken' : (job.status === 'active' ? 'active' : job.status);
      const nextRunAt = nextStatus === 'active' ? computeNextRunAt(job.schedule, finishedAt) : null;
      stmtUpdateState.run(nextStatus, nextFailures, errMsg.slice(0, 500), finishedAt, nextRunAt, row.approved_at, finishedAt, id);

      const rec = recordRun(id, timedOut ? 'timeout' : 'error', startedAt, finishedAt, undefined, errMsg.slice(0, 1000));
      const updated = get(id);
      if (updated) deps.broadcast({ type: 'job:updated', job: updated });
      if (tripped) {
        deps.broadcast({
          type: 'job:circuit_broken',
          jobId: job.id,
          title: job.title,
          error: errMsg,
          failures: nextFailures,
        });
      }
      return rec;
    } finally {
      clearTimeout(timeoutTimer);
      if (running === activeRun) running = null;
    }
  }

  async function tick(): Promise<void> {
    if (stopped || running) return;
    const due = stmtDue.get(Date.now());
    if (!due) return;
    await runJobNow(due.id, { fromTick: true }).catch(() => {});
  }

  return {
    list: () => stmtList.all().map(mapJob),
    get,
    findByAgent,
    listRuns: (jobId: string, limit = 20) => stmtListRuns.all(jobId, Math.max(1, Math.min(50, Math.floor(limit)))).map(mapRun),
    createJob,
    updateJob,
    approveJob,
    pauseJob,
    revokeJob,
    deleteJob,
    deleteByAgent,
    runJobNow,
    tick,
    vacuumInto(destPath: string): void {
      db.exec(`VACUUM INTO '${destPath.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    },
    quickCheck(): boolean {
      try {
        const row = db.query<{ quick_check: string }, []>('PRAGMA quick_check').get();
        return row?.quick_check === 'ok';
      } catch {
        return false;
      }
    },
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => { void tick(); }, Math.max(1000, deps.tickMs ?? 15_000));
    },
    stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (running) abortRunningJob(running.jobId);
      for (const s of [stmtList, stmtGet, stmtFindByAgent, stmtDue, stmtInsert, stmtUpdateState, stmtUpdateDef, stmtDelete, stmtInsertRun, stmtPruneRuns, stmtListRuns]) {
        try { s.finalize(); } catch { /* ignore */ }
      }
      db.close(false);
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
