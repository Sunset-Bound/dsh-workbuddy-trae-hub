"""Apply or undo the TRAE error reporting fix for dsh-channel-hub 1.4.1."""
from pathlib import Path
import argparse
import hashlib
import os
import shutil
import tempfile

changes = [
('agent-task.js','const isRate=response.status===429||upstreamCode===4011;', r'''if(response.status===403&&upstreamCode===4011&&/access_rejected\s*\[U002\]/i.test(text)){
 return {ok:false,status:403,upstreamCode,kind:"trae_access_denied",message:"TRAE 拒绝了聊天请求（HTTP 403，4011 access_rejected [U002]）。请核实该渠道的访问权限。"};
}
const isRate=response.status===429||upstreamCode===4011;'''),
('index.js','flow.failedUpstream(result);const status=result.kind===','''if(result.kind==="trae_access_denied"&&result.status===403){
 flow.failedUpstream({kind:"upstream"});
 return writeOpenAIError(res,403,result.kind,result.message);
}
flow.failedUpstream(result);const status=result.kind===''')]
hashes = [
    ('39e649f92078a513cba39cc22627de7b57c9c146815d141e28c186c69f68267e',
     'fb35fdb409f8c02deacd084daef399943164b6c0b25180fea787db8cb0552e2b'),
    ('788f30903c83b5a4043f6754a6bb45bfb34042ba87a2d55e4a3ccac0cf69dfd5',
     'd60268f3aee97f77d8b9d26020a1eff7707598283a285a191ac35780ee2d4cf0')
]

def write(path, data):
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        staged = Path(temp) / path.name
        staged.write_bytes(data)
        shutil.copymode(path, staged)
        os.replace(staged, path)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path, help='dsh-channel-hub package directory')
    parser.add_argument('--undo', action='store_true')
    parser.add_argument('--check', action='store_true', help='validate without writing')
    args = parser.parse_args()
    pending = []
    for (name, old, new), (before, after) in zip(changes, hashes):
        path = args.root / 'lib/providers/trae' / name
        if args.undo:
            old, new, before, after = new, old, after, before
        data = path.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        if digest == after:
            print(name, 'already in target state')
            continue
        if digest != before or data.count(old.encode()) != 1:
            raise SystemExit(f'{name}: unsupported file, no changes written')
        result = data.replace(old.encode(), new.encode())
        if hashlib.sha256(result).hexdigest() != after:
            raise SystemExit('Output mismatch, no changes written')
        pending.append((path, data, result))
    if args.check:
        print('Validated. Files to change:', len(pending))
        return
    done = []
    try:
        for path, data, result in pending:
            if path.read_bytes() != data:
                raise RuntimeError(f'{path} changed during patch')
            write(path, result)
            done.append((path, data))
    except BaseException:
        for path, data in reversed(done):
            write(path, data)
        raise
    print('Changed:', len(done))

if __name__ == '__main__':
    main()
