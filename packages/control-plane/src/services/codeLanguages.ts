/**
 * Inspect the interpreter without running a cell or creating/restarting kernels.
 * Cube's lightweight gateway accepts Python only, even if someone installs more
 * kernels. Other Jupyter images report their installed, named kernels. Never infer
 * support from shell binaries (the stock image has bash but no Bash kernel).
 */
export const CODE_LANGUAGES_PROBE = `python3 - <<'COREVELOS_CODE_LANGUAGES'
import json, urllib.request, urllib.error

def read_json(url):
 with urllib.request.urlopen(url, timeout=3) as response:
  raw = response.read(65537)
  if len(raw) > 65536: raise ValueError('Interpreter inventory is too large')
  return json.loads(raw)

try:
 runtime = read_json('http://127.0.0.1:49999/')
except urllib.error.HTTPError as error:
 if error.code != 404: raise
 runtime = {}
inventory = read_json('http://127.0.0.1:8888/api/kernelspecs')['kernelspecs']
if not isinstance(inventory, dict): raise ValueError('Invalid kernel inventory')
# Match interpreter kernel names, not arbitrary display names or installed tools.
names = {
 'python': {'python', 'python3'},
 'javascript': {'javascript', 'jslab'},
 'typescript': {'typescript', 'tslab'},
 'r': {'r', 'ir'},
 'java': {'java'},
 'bash': {'bash'},
}
installed = {name.lower() for name in inventory}
languages = [language for language, aliases in names.items() if installed & aliases]
if isinstance(runtime, dict) and runtime.get('service') == 'lightweight-python-code-interpreter':
 languages = [language for language in languages if language == 'python']
print(json.dumps({'languages': languages}))
COREVELOS_CODE_LANGUAGES`
