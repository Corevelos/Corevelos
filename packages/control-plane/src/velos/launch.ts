import { gzipSync } from 'node:zlib'

// The bundled knowledge base grows with the shipped skills. Keep the raw bound
// wide enough for the maintained skill library plus config, and allow enough
// chunks for its compressed payload while every env value stays under 32 KiB.
const MAX_RAW_BYTES = 262_144
const MAX_ENV_VALUE_BYTES = 32_768
const CHUNK_SIZE = 30_720
const MAX_CHUNKS = 6

/** Standard-library initialization runs in the same authorized command as the
 * server. The bundle contains maintained text/config references, never tokens.
 * Supports single-var (`COREVELOS_INIT_FILES`) and multi-chunk delivery so
 * skill libraries never hit the 32 KiB per-env-var transport ceiling. */
const initialize = String.raw`import base64,gzip,json,os,pathlib,tempfile
if 'COREVELOS_INIT_FILES' in os.environ:
 raw=os.environ['COREVELOS_INIT_FILES']
else:
 chunks=[]; i=0
 while f'COREVELOS_INIT_FILES_{i}' in os.environ:
  chunks.append(os.environ[f'COREVELOS_INIT_FILES_{i}']); i+=1
 raw=''.join(chunks)
bundle=json.loads(gzip.decompress(base64.b64decode(raw)))
for item in bundle['files']:
 p=pathlib.Path(item['path']); data=item['content'].encode('utf-8')
 if p.is_file() and not p.is_symlink() and p.stat().st_size==len(data):
  with p.open('rb') as f:
   if f.read(len(data)+1)==data: continue
 p.parent.mkdir(parents=True,exist_ok=True)
 fd,name=tempfile.mkstemp(prefix='.velos-',dir=p.parent)
 try:
  with os.fdopen(fd,'wb') as f: f.write(data)
  os.replace(name,p)
 finally:
  if os.path.exists(name): os.unlink(name)
for name in bundle['remove']:
 try: pathlib.Path(name).unlink()
 except FileNotFoundError: pass
`

export function velosLaunch(port: number, files: readonly { path: string; content: string }[], remove: readonly string[] = []) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid OpenCode port')
  const bytes = Buffer.from(JSON.stringify({ files, remove }))
  const payload = gzipSync(bytes).toString('base64')
  // Fit the existing command environment contract (<=32 KiB per env var) and bound decoder memory.
  if (bytes.length > MAX_RAW_BYTES || payload.length > CHUNK_SIZE * MAX_CHUNKS) {
    throw new Error('Velos initialization assets exceed the command budget')
  }
  const envs: Record<string, string> = {}
  const unsetNames: string[] = []
  if (payload.length <= MAX_ENV_VALUE_BYTES) {
    envs.COREVELOS_INIT_FILES = payload
    unsetNames.push('COREVELOS_INIT_FILES')
  } else {
    for (let i = 0, offset = 0; offset < payload.length; i += 1, offset += CHUNK_SIZE) {
      const name = `COREVELOS_INIT_FILES_${i}`
      envs[name] = payload.slice(offset, offset + CHUNK_SIZE)
      unsetNames.push(name)
    }
  }
  const code = Buffer.from(initialize).toString('base64')
  return {
    command: `python3 -I -S -c "import base64;exec(base64.b64decode('${code}'))" && unset ${unsetNames.join(' ')} && exec opencode serve --port ${port} --hostname 0.0.0.0`,
    envs,
  }
}
