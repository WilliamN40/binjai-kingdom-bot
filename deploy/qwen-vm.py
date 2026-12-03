#!/usr/bin/env python3
"""Runs, as root on the host, the server commands the owner approved in the chat for /qwen.

The bot writes data/qwen-vm/requests/<id>.json after the owner's ✅ on the card (only the owner's
Telegram id counts; src/secretary/qwen-vm.ts). binjaibot-qwen-vm.path starts this for each one.
Checks here, on the host:
- off unless QWEN_VM_ENABLED=true in the host's .env (the kill switch: remove it to stop);
- each request id runs once (ledger in a root-only folder the bot cannot write);
- the approval must be at most 15 minutes old;
- a command matching QWEN_VM_DENY (a regular expression in .env; default "payroll") is refused;
- 5 minutes per command; the output (last 3500 characters) goes to data/qwen-vm/results/<id>.json;
- every request and its outcome is appended to /var/log/binjaibot-qwen-vm.log.
"""
import datetime
import json
import os
import re
import subprocess
import sys

APP_DIR = os.environ.get('APP_DIR', '/home/ubuntu/binjaibot')
Q = os.path.join(APP_DIR, 'data', 'qwen-vm')
LEDGER_DIR = '/var/lib/binjaibot-qwen-vm'
LOG = '/var/log/binjaibot-qwen-vm.log'
MAX_AGE_S = 15 * 60
TIMEOUT_S = 300


def env_file() -> dict:
    out = {}
    try:
        for line in open(os.path.join(APP_DIR, '.env'), encoding='utf-8'):
            m = re.match(r'^([A-Z0-9_]+)=(.*)$', line.strip())
            if m:
                out[m.group(1)] = m.group(2).strip().strip('"').strip("'")
    except OSError:
        pass
    return out


def log(entry: dict) -> None:
    entry['at'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(LOG, 'a', encoding='utf-8') as f:
        f.write(json.dumps(entry, ensure_ascii=False) + '\n')
    os.chmod(LOG, 0o600)


def write_result(rid: str, result: dict) -> None:
    folder = os.path.join(Q, 'results')
    os.makedirs(folder, exist_ok=True)
    st = os.stat(os.path.join(APP_DIR, 'data'))
    os.chown(folder, st.st_uid, st.st_gid)
    tmp = os.path.join(folder, f'.{rid}.tmp')
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump({'id': rid, **result}, f, ensure_ascii=False)
    os.chown(tmp, st.st_uid, st.st_gid)
    os.replace(tmp, os.path.join(folder, f'{rid}.json'))


def main() -> int:
    folder = os.path.join(Q, 'requests')
    try:
        names = sorted(n for n in os.listdir(folder) if n.endswith('.json'))
    except FileNotFoundError:
        return 0
    os.makedirs(LEDGER_DIR, mode=0o700, exist_ok=True)
    ledger = os.path.join(LEDGER_DIR, 'ran.txt')
    done = set(open(ledger).read().split()) if os.path.exists(ledger) else set()
    settings = env_file()
    enabled = settings.get('QWEN_VM_ENABLED', '').lower() == 'true'
    deny = settings.get('QWEN_VM_DENY', 'payroll')
    for name in names:
        path = os.path.join(folder, name)
        rid = name[:-5]
        try:
            req = json.load(open(path, encoding='utf-8'))
        except (OSError, ValueError):
            req = None
        os.remove(path)
        if not re.fullmatch(r'[0-9a-f]{16}', rid) or not isinstance(req, dict) or req.get('id') != rid or not isinstance(req.get('command'), str):
            log({'id': rid, 'refused': 'malformed request'})
            continue
        command = req['command']
        refused = None
        if not enabled:
            refused = 'server commands are switched off (QWEN_VM_ENABLED is not true in the host .env)'
        elif rid in done:
            refused = 'this command already ran once'
        else:
            try:
                approved = datetime.datetime.fromisoformat(str(req.get('approvedAt')).replace('Z', '+00:00'))
                age = (datetime.datetime.now(datetime.timezone.utc) - approved).total_seconds()
            except ValueError:
                age = None
            if age is None or age > MAX_AGE_S or age < -60:
                refused = 'the approval is older than 15 minutes'
            elif deny and re.search(deny, command, re.I):
                refused = f'the command matches QWEN_VM_DENY ({deny})'
        if refused:
            log({'id': rid, 'command': command, 'refused': refused})
            write_result(rid, {'code': None, 'output': '', 'refused': refused})
            continue
        with open(ledger, 'a') as f:
            f.write(rid + '\n')
        done.add(rid)
        log({'id': rid, 'command': command, 'approvedBy': req.get('approvedBy'), 'event': 'start'})
        try:
            p = subprocess.run(['bash', '-c', command], cwd='/root', stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.STDOUT, timeout=TIMEOUT_S)
            code, output = p.returncode, p.stdout.decode('utf-8', 'replace')
        except subprocess.TimeoutExpired as e:
            code, output = None, (e.stdout or b'').decode('utf-8', 'replace') + f'\n(stopped after {TIMEOUT_S} s)'
        log({'id': rid, 'event': 'end', 'code': code})
        write_result(rid, {'code': code, 'output': output[-3500:]})
    return 0


if __name__ == '__main__':
    sys.exit(main())
