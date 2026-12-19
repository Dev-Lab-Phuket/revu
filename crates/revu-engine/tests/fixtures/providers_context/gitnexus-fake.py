import json
import os
import pathlib
import subprocess
import sys

cli, action, *args = sys.argv
root = pathlib.Path.cwd()
home = pathlib.Path(os.environ['HOME'])
registry = pathlib.Path(os.environ['GITNEXUS_HOME'])
storage = pathlib.Path(os.environ['GITNEXUS_STORAGE_PATH'])
assert home.parent == root.parent == registry.parent == storage.parent
assert not os.environ.get('GH_TOKEN')
assert 'fallback.json' not in [p.name for p in registry.iterdir()]
head = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
row = dict(path=str(root), lastCommit=head)
source = (root / 'api.ts').read_text()
assert not (root / 'linked.ts').is_symlink()

if action == 'analyze':
    assert args == [str(root), '--index-only', '--skip-fts', '--workers', '1', '--max-file-size', '512']
    storage.mkdir()
    ('root_marker' in source) and (home / 'marker').write_text('analyzed')
    (registry / 'registry.json').write_text(json.dumps([row]))
    architecture = {'aarch64': 'arm64', 'arm64': 'arm64', 'x86_64': 'x64'}[os.uname().machine]
    receipt = dict(schemaVersion=4, cliVersion='1.6.12',
                   runtime=dict(executablePath=str(pathlib.Path(sys.executable).resolve()), platform=sys.platform,
                                architecture=architecture, version='fake-v1', modulesAbi='1'),
                   build=dict(digest='build'), dependencyRuntime=dict(digest='deps'))
    hashes = {} if 'ingestion_missing' in source else {'api.ts': 'a' * 40}
    (storage / 'gitnexus.json').write_text(json.dumps(dict(lastCommit=head, schemaFingerprint='schema',
        runnerIdentity=receipt, fileHashes=hashes)))
    sys.exit(0)

assert action == 'mcp'
with (home / 'calls').open('a') as log:
    while line := sys.stdin.buffer.readline():
        size = int(line.split(b':')[1])
        assert sys.stdin.buffer.readline() == b'\r\n'
        request = json.loads(sys.stdin.buffer.read(size))
        if 'id' not in request:
            continue
        name = request.get('params', {}).get('name', request['method'])
        args = request.get('params', {}).get('arguments', {})
        log.write(name + '\n')
        log.flush()
        if name not in ['initialize', 'list_repos']:
            assert args['repo'] == str(root)
        label = 'prSymbol' if 'prSymbol' in source else 'baseSymbol'
        if name == 'list_repos':
            result = [row]
        elif name == 'detect_changes':
            assert args['scope'] == 'compare'
            if (home / 'fail-detect').exists():
                (home / 'fail-detect').unlink()
                print(json.dumps(dict(jsonrpc='2.0', id=request['id'], error=dict(code=-32603, message='fixture failure'))), flush=True)
                continue
            if (home / 'cancel-detect').exists():
                (home / 'cancel-detect').unlink()
                (home / 'cancelled').touch()
                import time
                time.sleep(60)
            result = {'changed_symbols': [dict(uid='function:api', file='api.ts', name=label, kind='Function', line=1)]}
            if 'secondSymbol' in source:
                result['changed_symbols'].append(dict(uid='function:second', file='api.ts', name='secondSymbol', kind='Function', line=2))
        elif name == 'impact' and 'target_uid' in args:
            if args['target_uid'] == 'function:second':
                result = {'isError': True}
            else:
                result = dict(target=dict(id='function:api'), epistemic='exact', risk='LOW',
                              summary=dict(direct=1), byDepthCounts={'1': 1}, affected_processes=[],
                              byDepth={'1': [dict(filePath='caller.ts', line=1, excerpt=label + '()')]})
                if (home / 'wrong-impact').exists():
                    (home / 'wrong-impact').unlink()
                    result['target']['id'] = 'function:wrong'
                    result['affected_processes'] = [dict(id='wrong', label='Wrong flow')]
                if (home / 'partial-impact').exists():
                    (home / 'partial-impact').unlink()
                    result['partial'] = True
                if 'count_missing' in source:
                    del result['summary']['direct']
        elif name in ['impact', 'context']:
            assert args.get('target', args.get('name')) == label
            assert not args.get('include_content')
            text = json.dumps({'name': label, 'head': head, 'graph': str(root)})
            if args.get('file_path') == 'bad-footer.ts':
                text += '\n\n---\n**Next:** unrecognized guidance'
            elif args.get('file_path') == 'oversized.ts':
                text += ' ' * (16 * 1024)
            elif name == 'impact':
                text += '\n\n---\n**Next:** Review d=1 items first (WILL BREAK). To check affected execution flows, READ gitnexus://repo/fixture/processes.'
            result = {'content': [{'type': 'text', 'text': text}]}
        else:
            result = {}
        if 'revu-fixture-mcp-text' in source and name in ('list_repos', 'detect_changes', 'impact') and 'content' not in result:
            result = {'content': [{'type': 'text', 'text': json.dumps(result)}]}
        print(json.dumps(dict(jsonrpc='2.0', id=request['id'], result=result)), flush=True)
