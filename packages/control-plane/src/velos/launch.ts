import { gzipSync } from 'node:zlib'

/** Standard-library initialization runs in the same authorized command as the
 * server. The bundle contains maintained text/config references, never tokens. */
const initialize = String.raw`import base64,gzip,json,os,pathlib,tempfile
bundle=json.loads(gzip.decompress(base64.b64decode(os.environ['COREVELOS_INIT_FILES'])))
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
  // Fit the existing command environment contract and bound decoder memory.
  if (bytes.length > 196_608 || payload.length > 32_768) throw new Error('Velos initialization assets exceed the command budget')
  const code = Buffer.from(initialize).toString('base64')
  return {
    command: `python3 -I -S -c "import base64;exec(base64.b64decode('${code}'))" && unset COREVELOS_INIT_FILES && exec opencode serve --port ${port} --hostname 0.0.0.0`,
    envs: { COREVELOS_INIT_FILES: payload },
  }
}
