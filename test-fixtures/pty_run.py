#!/usr/bin/env python3
# 테스트 전용: 명령을 가짜 TTY 안에서 실행하고, 화면에 expect 문자열이 나오면 send 를 입력해 준다.
# usage: pty_run.py '<json spec>' -- cmd args...
# spec: {"out": 로그파일, "timeout": 초, "env": {...}, "cwd": ..., "steps": [{"expect": 문자열, "send": 입력 | "send_file": 파일, "regex": 정규식(그룹1을 입력)}]}
import json, os, pty, re, select, sys, time

spec = json.loads(sys.argv[1]); cmd = sys.argv[sys.argv.index('--') + 1:]
pid, fd = pty.fork()
if pid == 0:
    if spec.get('cwd'): os.chdir(spec['cwd'])
    env = dict(os.environ); env.update(spec.get('env', {}))
    os.execvpe(cmd[0], cmd, env)
buf = ''; pos = 0; steps = list(spec.get('steps', [])); deadline = time.time() + spec.get('timeout', 40)
out = open(spec['out'], 'w', encoding='utf-8', errors='replace', buffering=1)
status = None
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: d = os.read(fd, 4096)
        except OSError: d = b''
        if not d: break
        t = d.decode('utf-8', 'replace'); buf += t; out.write(t)
    if steps:
        st = steps[0]; i = buf.find(st['expect'], pos)
        if i >= 0:
            if 'send_file' in st:
                try: m = re.search(st['regex'], open(st['send_file'], encoding='utf-8', errors='replace').read())
                except OSError: m = None
                if not m: continue
                val = m.group(1) + '\n'
            else: val = st['send']
            pos = i + len(st['expect']); steps.pop(0); os.write(fd, val.encode()); 
try:
    p, s = os.waitpid(pid, os.WNOHANG)
    if p == 0:
        time.sleep(1); p, s = os.waitpid(pid, os.WNOHANG)
    if p == 0: os.kill(pid, 9); os.waitpid(pid, 0); status = 124
    else: status = os.WEXITSTATUS(s) if os.WIFEXITED(s) else 128 + os.WTERMSIG(s)
except ChildProcessError: status = 0
sys.exit(status)
