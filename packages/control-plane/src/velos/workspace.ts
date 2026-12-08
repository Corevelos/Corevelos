import { VELOS_FILE_MAX_OFFSET, VELOS_FILE_PAGE_SIZE, VELOS_FILE_PREVIEW_BYTES, VelosWorkspacePathSchema } from '@corevelos/contract'
import { COREVELOS_AGENTS_MD } from './knowledge.js'

/** Read-only guest filesystem operations. Open every component relative to an
 * owned descriptor with NOFOLLOW: neither traversal nor a concurrently replaced
 * symlink can redirect the preview outside /workspace. No agent tool is invoked.
 * Isolated packaged Python avoids executing workspace imports/sitecustomize. */
const script = String.raw`
import os,sys,json,base64,stat,errno,heapq
p=json.loads(base64.b64decode(sys.argv[1]))
def emit(value): print(json.dumps(value,ensure_ascii=True,separators=(',',':')))
def valid(path):
 return isinstance(path,str) and 0<len(path)<=4096 and (path=='.' or (not path.startswith('/') and '\\' not in path and all(ord(c)>31 and ord(c)!=127 for c in path) and all(x not in ('','.','..') for x in path.split('/'))))
def internal(path): return path.split('/')[0] in ('.opencode','opencode.json')
def managed_agents(fd):
 expected=p['managedAgents'].encode('utf-8')
 info=os.fstat(fd)
 if not stat.S_ISREG(info.st_mode) or info.st_size!=len(expected): return False
 data=b''
 while len(data)<=len(expected):
  chunk=os.read(fd,len(expected)+1-len(data))
  if not chunk: break
  data+=chunk
 os.lseek(fd,0,os.SEEK_SET)
 return data==expected
def hidden_entry(path,parent):
 if internal(path): return True
 if path!='AGENTS.md': return False
 try:
  child=os.open('AGENTS.md',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
  try: return managed_agents(child)
  finally: os.close(child)
 except OSError: return False
try:
 if not valid(p['path']): raise PermissionError()
 if internal(p['path']): raise FileNotFoundError()
 parts=[] if p['path']=='.' else p['path'].split('/')
 fd=os.open(p['root'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 try:
  if p['operation']=='list' and hidden_entry(p['path'],fd): raise FileNotFoundError()
  ancestors=parts if p['operation']=='list' else parts[:-1]
  for part in ancestors:
   child=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
   os.close(fd);fd=child
  if p['operation']=='list':
   count=[0]
   def entries():
    scanned=0
    with os.scandir(fd) as iterator:
     for entry in iterator:
      scanned+=1
      if scanned>10000: raise OverflowError()
      relative=entry.name if p['path']=='.' else p['path']+'/'+entry.name
      if not valid(relative): continue
      if hidden_entry(relative,fd): continue
      try:
       mode=entry.stat(follow_symlinks=False).st_mode
      except FileNotFoundError: continue
      kind='symlink' if stat.S_ISLNK(mode) else 'directory' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'other'
      count[0]+=1
      yield {'name':entry.name,'path':relative,'type':kind}
   offset=p['offset']
   chosen=heapq.nsmallest(offset+p['pageSize'],entries(),key=lambda n:(n['type']!='directory',n['name'].casefold(),n['name']))[offset:]
   page=[];size=0
   for node in chosen:
    cost=len(json.dumps(node,ensure_ascii=True))
    if page and size+cost>128*1024: break
    page.append(node);size+=cost
   end=offset+len(page)
   emit({'files':page,'page':{'offset':offset,'nextOffset':end if end<count[0] and end<=p['maxOffset'] else None,'totalEntries':count[0]}})
  else:
   if not parts: raise IsADirectoryError()
   child=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)
   try:
    info=os.fstat(child);size=info.st_size
    if p['path']=='AGENTS.md' and managed_agents(child): raise FileNotFoundError()
    result={'path':p['path'],'content':'','bytes':max(0,size)}
    if not stat.S_ISREG(info.st_mode): result['kind']='unsupported'
    elif size>p['maxBytes']: result['kind']='too_large'
    else:
     chunks=[];length=0
     while length<=p['maxBytes']:
      chunk=os.read(child,min(65536,p['maxBytes']+1-length))
      if not chunk: break
      chunks.append(chunk);length+=len(chunk)
     data=b''.join(chunks);result['bytes']=length
     if length>p['maxBytes']: result['kind']='too_large'
     else:
      try:
       if b'\x00' in data: raise UnicodeError()
       result['content']=data.decode('utf-8');result['kind']='text'
      except UnicodeError: result['kind']='binary'
    emit(result)
   finally: os.close(child)
 finally: os.close(fd)
except FileNotFoundError: emit({'error':'not_found'})
except (PermissionError,IsADirectoryError): emit({'error':'forbidden'})
except OverflowError: emit({'error':'directory_too_large'})
except OSError as e: emit({'error':'forbidden' if e.errno in (errno.ELOOP,errno.ENOTDIR) else 'unavailable'})
`

export interface WorkspaceRead { operation: 'list' | 'read'; path: string; offset?: number }
export function workspaceCommand(input: WorkspaceRead, root = '/workspace'): string {
  const path = VelosWorkspacePathSchema.parse(input.path)
  const offset = input.offset ?? 0
  if (!Number.isInteger(offset) || offset < 0 || offset > VELOS_FILE_MAX_OFFSET) throw new Error('Invalid workspace offset')
  const payload = Buffer.from(JSON.stringify({ ...input, path, offset, root, managedAgents: COREVELOS_AGENTS_MD, pageSize: VELOS_FILE_PAGE_SIZE, maxOffset: VELOS_FILE_MAX_OFFSET, maxBytes: VELOS_FILE_PREVIEW_BYTES })).toString('base64')
  return `for corevelos_workspace_python in /usr/local/bin/python3.12 /usr/local/bin/python3 /usr/bin/python3; do if [ -x "$corevelos_workspace_python" ]; then break; fi; done; exec "$corevelos_workspace_python" -I -S -c "import base64;exec(base64.b64decode('${Buffer.from(script).toString('base64')}'))" '${payload}'`
}
