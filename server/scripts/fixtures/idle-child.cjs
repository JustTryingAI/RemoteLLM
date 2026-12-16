// Test-only preload. Replace only the explicitly selected fake app-server.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const spawn = cp.spawn;
const home = process.env.IDLE_TEST_DIR;
const trace = (event, pid) =>
  fs.appendFileSync(path.join(home, 'trace'), JSON.stringify([Date.now(), event, pid]) + '\n');
const program = String.raw`
import os,sys,json,time,subprocess
from pathlib import Path
root=Path(os.environ['IDLE_TEST_DIR'])
def log(name):
    with (root/'trace').open('a') as f: print(json.dumps([int(time.time()*1000),name,os.getpid()]),file=f)
def send(obj): print(json.dumps(obj),flush=True)
def hold():
    subprocess.Popen([sys.executable,'-I','-c',"""import time,os,pathlib
release=pathlib.Path(os.environ['IDLE_TEST_DIR'])/'release'
end=time.time()+16
while not release.exists() and time.time()<end: time.sleep(.02)
print('background output',flush=True)
print('background diagnostic',file=__import__('sys').stderr,flush=True)
release.with_name('survived').touch()
"""],close_fds=False,stdin=subprocess.DEVNULL,stdout=sys.stdout,stderr=sys.stderr)
started=False
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg: continue
    method=msg['method']
    result={}
    if method=='config/read':result={'config':{}}
    if method=='model/list':result={'data':[]}
    if method in ('thread/start','thread/resume'):
        log(method)
        if method=='thread/start':
            started=True
            if os.environ['HOLD']=='1':hold()
        if method=='thread/resume':
            assert msg['params']['threadId']=='test-thread'
            if os.environ['LOCK']=='1':
                send({'id':msg['id'],'error':{'message':'already has an active writer','code':-32600}})
                continue
        result={'thread':{'id':'test-thread'},'model':'test','reasoningEffort':'medium'}
    if method=='turn/start':
        log(method)
        result={'turn':{'id':'turn'}}
    send({'id':msg['id'],'result':result})
    if method=='turn/start':
        for name,status in [('turn/started','inProgress'),('turn/completed','completed')]:
            send({'method':name,'params':{'threadId':'test-thread','turn':{'id':'turn','status':status}}})
if started and os.environ['HOLD']=='2':
    end=time.time()+12
    while not (root/'release').exists() and time.time()<end: time.sleep(.02)
`;
if (home) {
  cp.spawn = function (file, args, opts) {
    if (args?.[0] !== 'app-server' || file !== process.execPath) return spawn(file, args, opts);
    const child = spawn('python', ['-I', '-u', '-c', program], opts);
    for (const event of ['exit', 'close']) child.on(event, () => trace(event, child.pid));
    return child;
  };
  require('node:module').syncBuiltinESMExports();
}
