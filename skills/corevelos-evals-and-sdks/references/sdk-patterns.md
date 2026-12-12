# Corevelos SDK Production Recipes (TypeScript & Python)

## 1. Python High-Concurrency Async Evals (`corevelos`)

```bash
pip install corevelos
export COREVELOS_API_KEY="cv_..."
export COREVELOS_API_URL="https://api.corevelos.com" # or http://127.0.0.1:8787 self-hosted
```

```python
import asyncio
import time
from corevelos import AsyncCorevelosClient, AsyncSandbox

RUN_ID = f"eval-{int(time.time())}"
MAX_CONCURRENCY = 32
TASKS = [f"task-{i}" for i in range(100)]

async def eval_task(client: AsyncCorevelosClient, sem: asyncio.Semaphore, task_id: str) -> dict:
    async with sem:
        async with await AsyncSandbox.create(
            client=client,
            template="base",
            metadata={"run_id": RUN_ID, "task_id": task_id},
            timeout_seconds=300,
            auto_pause=False,
        ) as sb:
            res = await sb.commands.run("pytest -q", timeout_ms=120_000)
            return {"task_id": task_id, "exit_code": res["exitCode"]}

async def main() -> None:
    sem = asyncio.Semaphore(MAX_CONCURRENCY)
    async with AsyncCorevelosClient(max_connections=300, max_retries=5) as client:
        try:
            results = await asyncio.gather(
                *(eval_task(client, sem, t) for t in TASKS),
                return_exceptions=True,
            )
            passed = sum(1 for r in results if isinstance(r, dict) and r["exit_code"] == 0)
            print(f"{RUN_ID}: {passed}/{len(TASKS)} passed")
        finally:
            await AsyncSandbox.bulk_kill(client=client, metadata={"run_id": RUN_ID})

asyncio.run(main())
```

## 2. TypeScript Parallel Evals & Bulk Cleanup (`@corevelos/sdk`)

```ts
import { CorevelosClient, Sandbox } from '@corevelos/sdk'

const client = new CorevelosClient({ maxRetries: 5 })
const runId = `swe-${Date.now()}`
const tasks = Array.from({ length: 50 }, (_, i) => `task-${i}`)

async function runPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) {
  const queue = [...items]
  const out: PromiseSettledResult<R>[] = []
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (queue.length > 0) {
        const item = queue.shift()!
        try {
          out.push({ status: 'fulfilled', value: await fn(item) })
        } catch (reason) {
          out.push({ status: 'rejected', reason })
        }
      }
    }),
  )
  return out
}

try {
  const settled = await runPool(tasks, 25, async (taskId) => {
    const sb = await Sandbox.create({
      client,
      metadata: { run_id: runId, task_id: taskId },
      timeoutSeconds: 300,
      autoPause: false,
    })
    try {
      const res = await sb.commands.run('pytest -q', { timeoutMs: 120_000 })
      return { taskId, exitCode: res.exitCode }
    } finally {
      await sb.kill()
    }
  })
  console.log('Completed:', settled.filter((r) => r.status === 'fulfilled').length)
} finally {
  await Sandbox.bulkKill({ client, metadata: { run_id: runId } })
}
```

## 3. Multi-Tenant SaaS Workspace (TypeScript)

```ts
import { CorevelosClient, Sandbox, Tenants } from '@corevelos/sdk'

const client = new CorevelosClient()
const tenants = new Tenants(client)

await tenants.upsertQuota(projectId, 'usr_alice', {
  maxRunningSandboxes: 2,
  maxPausedSandboxes: 10,
  spendCapMicros: 5_000_000, // $5.00/mo hard cap
})

const sb = await Sandbox.create({
  client,
  autoPause: true,
  autoResume: true,
  idleTimeoutSeconds: 300,
  pausedTtlSeconds: 7 * 86_400,
  exposure: 'restricted',
  metadata: { tenant_id: 'usr_alice' },
})

const previewUrl = await sb.getPreviewUrl(3000, { signed: true, ttlSeconds: 900 })
const browserToken = await sb.createScopedToken({
  scopes: ['files', 'pty', 'ports'],
  allowedPorts: [3000],
  ttlSeconds: 900,
})

for await (const event of sb.files.watch('/workspace', { recursive: true })) {
  if (event.type === 'change') console.log(event.event, event.path)
}
```

## 4. E2B Compatibility Facade

```python
from corevelos.e2b import CodeInterpreter

sb = CodeInterpreter.create()
try:
    execution = sb.run_code('print("hello")')
    sb.beta_pause()
finally:
    sb.close()
```

```ts
import { CodeInterpreter } from '@corevelos/sdk/e2b'

const sb = await CodeInterpreter.create()
try {
  const exec = await sb.runCode('print("hello")')
  console.log(exec.text)
} finally {
  await sb.close()
}
```
