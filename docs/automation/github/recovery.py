"""Offline recovery helper for Ubuntu. Requires Python 3.11+, Node LTS and age.
Use only secrets from the current job. Never trust a public key from the archive.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

def require(test):
    if not test:
        raise ValueError("invalid recovery evidence")

def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()

def check_id(name):
    require(re.fullmatch(r'backup-[a-zA-Z0-9_-]{1,160}', name))

def relative(name):
    require(isinstance(name, str) and not re.search(r'[\x00-\x1f\\:]', name))
    require(all(p not in ('', '.', '..') for p in name.split('/')))
    return name

def inventory(root):
    manifest = root / 'backup-manifest.json'
    m = json.loads(manifest.read_bytes())
    require(m['format'] == 1 and m['success'] is True and m['status'] == 'completed')
    require(not m['failed_components'] and m['components'] and all(c['success'] is True for c in m['components'].values()))
    seen = {'backup-manifest.json'}
    for item in m['files']:
        key = relative(item['path'])
        require(key not in seen)
        seen.add(key)
        p = root / key
        require(p.is_file() and not p.is_symlink() and p.stat().st_nlink == 1)
        require(p.stat().st_size == item['bytes'] and sha(p) == item['sha256'])
    actual = set()
    for p in root.rglob('*'):
        require(not p.is_symlink())
        if not p.is_dir():
            require(p.is_file())
            actual.add(p.relative_to(root).as_posix())
    require(actual == seen)
    return sha(manifest), sorted(seen)

def signature(raw, key, sig=None):
    code = """
    const c=require('crypto'),[data,key,sig]=JSON.parse(require('fs').readFileSync(0));
    const bytes=Buffer.from(data,'base64');
    if(sig===null){
      const k=c.createPrivateKey(key);
      if(k.asymmetricKeyType!=='ed25519')process.exit(2);
      process.stdout.write(c.sign(null,bytes,k).toString('base64'));
    }else{
      const k=c.createPublicKey(key);
      if(k.asymmetricKeyType!=='ed25519'||!c.verify(null,bytes,k,Buffer.from(sig,'base64')))process.exit(2);
    }"""
    message = json.dumps([base64.b64encode(raw).decode(), key, sig]).encode()
    return subprocess.run(['node','-e',code], input=message, capture_output=True, check=True).stdout

def seal(root, out):
    key = os.environ.pop('SMOONB_SIGN_KEY')
    check_id(root.name)
    require(not root.is_symlink() and not out.exists())
    digest, files = inventory(root)
    recipients = os.environ['SMOONB_RECIPIENTS'].split()
    require(len(set(recipients)) >= 2 and all(re.fullmatch('age1[a-z0-9]{58}',r) for r in recipients))
    with tempfile.TemporaryDirectory(dir=out.parent) as work:
        dest = Path(work)
        payload = dest / 'backup.age'
        argv = ['age','-o',str(payload)]
        for r in recipients:
            argv.extend(['-r',r])
        with subprocess.Popen(argv,stdin=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
            with proc.stdin, tarfile.open(fileobj=proc.stdin,mode='w|gz') as tar:
                for name in files:
                    tar.add(root / name,arcname=name,recursive=False)
            require(proc.wait()==0)
        require(inventory(root)==(digest,files))
        raw=json.dumps(dict(format=1, backup=root.name, manifest=digest, sha256=sha(payload),
            run=os.environ['GITHUB_RUN_ID'], repository=os.environ['GITHUB_REPOSITORY'],
            commit=os.environ['GITHUB_SHA']),sort_keys=True).encode()
        (dest/'proof.json').write_bytes(raw)
        (dest/'proof.sig').write_bytes(signature(raw,key))
        dest.rename(out)

def recover(src,out):
    key = os.environ.pop('SMOONB_AGE_IDENTITY')
    public = os.environ['SMOONB_VERIFY_KEY']
    require(all((src/n).is_file() and not (src/n).is_symlink() for n in ('proof.json','proof.sig','backup.age')))
    require((src/'proof.json').stat().st_size < 4096 and (src/'proof.sig').stat().st_size == 88)
    raw=(src/'proof.json').read_bytes()
    signature(raw,public,(src/'proof.sig').read_text())
    proof=json.loads(raw)
    check_id(proof['backup'])
    require(proof['format']==1 and proof['repository']==os.environ['SOURCE_REPOSITORY']
        and proof['run']==os.environ['SOURCE_RUN'] and proof['commit']==os.environ['SOURCE_SHA'])
    payload=src/'backup.age'
    require(sha(payload)==proof['sha256'])
    out.mkdir(mode=0o700,parents=True,exist_ok=True)
    target=out/proof['backup']
    require(not os.path.lexists(target))
    with tempfile.TemporaryDirectory(dir=out) as work:
        temp=Path(work)
        with subprocess.Popen(['age','-d','-i','-',str(payload)],stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
            with proc.stdin:
                proc.stdin.write(key.strip().encode()+b'\n')
            with proc.stdout:
                with tarfile.open(fileobj=proc.stdout,mode='r|gz') as archive:
                    for member in archive:
                        require(member.isreg() and not member.issparse())
                        file=temp/relative(member.name)
                        file.parent.mkdir(parents=True,exist_ok=True)
                        with archive.extractfile(member) as stream, file.open('xb') as dest:
                            shutil.copyfileobj(stream,dest)
                while proc.stdout.read(65536):
                    pass
            require(proc.wait()==0)
        require(inventory(temp)[0]==proof['manifest'])
        require(not os.path.lexists(target))
        edge=json.loads((temp/'backup-manifest.json').read_bytes())['components'].get('edge_functions',{})
        if edge.get('success') is True and edge.get('functions')==[] and edge.get('functions_count')==0:
            (temp/'edge-functions').mkdir(mode=0o700,exist_ok=True)
        temp.rename(target)
    print(target.name)

if __name__=='__main__':
    os.umask(0o077)
    try:
        require(len(sys.argv)==4)
        {'seal':seal,'recover':recover}[sys.argv[1]](Path(sys.argv[2]),Path(sys.argv[3]))
    except Exception:
        sys.exit('Recovery operation rejected. Check evidence, identity and destination.')
