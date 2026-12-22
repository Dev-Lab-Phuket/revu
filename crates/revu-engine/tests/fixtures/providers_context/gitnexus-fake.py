import json
import os
import pathlib
import subprocess
import sys
import time

cli, action, *args = sys.argv
controls = pathlib.Path(cli).parent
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
local_label = next((line.split()[-1] for line in source.splitlines()
                    if line.startswith('// local-symbol ')), None)
assert not (root / 'linked.ts').is_symlink()
assert not (root / 'untracked.ts').exists()
if local_label:
    assert not (root.parent / 'launcher-ran').exists()
    assert os.environ['GITNEXUS_LBUG_EXTENSION_INSTALL'] == 'never'
    assert not os.environ.get('REVU_STATE_PATH')

if action == 'analyze':
    assert args == [str(root), '--index-only', '--skip-fts', '--workers', '1', '--max-file-size', '512']
    if local_label == 'failedSymbol':
        sys.exit(1)
    if (controls / 'block-analysis').exists():
        receipt = controls / 'analyzer-started'
        pending = receipt.with_suffix('.pending')
        pending.write_text(json.dumps(dict(pid=os.getpid(), snapshot=str(root.parent))))
        pending.rename(receipt)
        time.sleep(60)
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
        label = local_label or ('prSymbol' if 'prSymbol' in source else 'baseSymbol')
        if name == 'list_repos':
            close_stdin = controls / 'close-stdin-after-inventory'
            if close_stdin.exists():
                close_stdin.unlink()
                os.close(0)
                print(json.dumps(dict(jsonrpc='2.0', id=request['id'], result=[row])), flush=True)
                time.sleep(60)
            result = [row]
        elif name == 'detect_changes':
            assert args['scope'] == 'compare'
            if local_label:
                base_path = args['base_ref'] + ':api.ts'
                base = subprocess.run(['git', 'show', base_path], text=True, capture_output=True)
                expected = next(line.split()[-1] for line in source.splitlines()
                                if line.startswith('// local-base '))
                if expected == 'empty':
                    assert base.returncode != 0
                    assert not subprocess.check_output(['git', 'ls-tree', args['base_ref']])
                else:
                    assert base.returncode == 0 and f'// local-symbol {expected}\n' in base.stdout
            if (home / 'fail-detect').exists():
                (home / 'fail-detect').unlink()
                print(json.dumps(dict(jsonrpc='2.0', id=request['id'], error=dict(code=-32603, message='fixture failure'))), flush=True)
                continue
            if (home / 'cancel-detect').exists():
                (home / 'cancel-detect').unlink()
                (home / 'cancelled').touch()
                time.sleep(60)
            if (controls / 'invalidate-on-discovery').exists():
                (storage / 'gitnexus.json').write_text('{}')
                (controls / 'invalidate-on-discovery').unlink()
            result = {'changed_symbols': [dict(uid='function:api', file='api.ts', name=label, kind='Function', line=1)]}
            if local_label:
                # GitNexus 1.6.12 names changed symbols without a line.
                result['changed_symbols'] = [dict(id='function:api', name=label, type='Function',
                                                  filePath='api.ts', change_type='touched')]
            if (home / 'partial-detect').exists():
                (home / 'partial-detect').unlink()
                result['partial'] = True
            if 'secondSymbol' in source:
                result['changed_symbols'].append(dict(uid='function:second', file='api.ts', name='secondSymbol', kind='Function', line=2))
            if (home / 'location-only').exists():
                del result['changed_symbols'][0]['uid']
            if (home / 'unlocated-declaration').exists():
                variant = (home / 'unlocated-declaration').read_text()
                if variant == 'zero':
                    result['changed_symbols'][0]['line'] = 0
                elif variant == 'second':
                    del result['changed_symbols'][1]['line']
                else:
                    del result['changed_symbols'][0]['line']
        elif name == 'impact' and ('target_uid' in args or 'line' in args):
            lookup = args.get('target_uid', 'location')
            with (home / 'impact-targets').open('a') as targets:
                targets.write(lookup + '\n')
            if lookup == 'function:second':
                if (home / 'cancel-impact').exists():
                    (home / 'cancel-impact').unlink()
                    (home / 'cancelled').touch()
                result = {'isError': True}
                if (home / 'recover-second').exists():
                    result = dict(target=dict(id='function:second'), epistemic='exact', risk='LOW',
                                  summary=dict(direct=1), byDepthCounts={'1': 1}, affected_processes=[],
                                  byDepth={'1': [dict(filePath='caller.ts', line=2, excerpt='secondSymbol()')]})
            else:
                result = dict(target=dict(id='function:api'), epistemic='exact', risk='LOW',
                              summary=dict(direct=1), byDepthCounts={'1': 1}, affected_processes=[],
                              byDepth={'1': [dict(filePath='caller.ts', line=1, excerpt=label + '()')]})
                if local_label:
                    caller = (root / 'caller.ts').read_text().splitlines()[1]
                    assert f'return {label}();' in caller
                    # GitNexus 1.6.12 names callers without a line or an excerpt.
                    result['byDepth']['1'] = [dict(depth=1, id='Function:caller.ts:callIt', name='callIt',
                        type='Function', filePath='caller.ts', relationType='CALLS', confidence=0.9, processes=[])]
                if (home / 'wrong-impact').exists():
                    (home / 'wrong-impact').unlink()
                    result['target']['id'] = 'function:wrong'
                    result['affected_processes'] = [dict(id='wrong', label='Wrong flow')]
                if (home / 'partial-impact').exists():
                    (home / 'partial-impact').unlink()
                    result['partial'] = True
                if (home / 'count-missing').exists():
                    (home / 'count-missing').unlink()
                    del result['summary']['direct']
                if lookup == 'location':
                    assert args['file_path'] == 'api.ts' and args['line'] == 1
                    result['target'] = dict(name=label, filePath='api.ts', type='Function')
                    if (home / 'wrong-target-line').exists():
                        result['target']['line'] = 2
                    if (home / 'correct-target-line').exists():
                        result['target']['line'] = 1
                if (home / 'zero-with-caller').exists():
                    result['summary']['direct'] = result['byDepthCounts']['1'] = 0
                if (home / 'caller-rows').exists():
                    caller = result['byDepth']['1'][0]
                    second = dict(caller, excerpt='second excerpt')
                    variant = (home / 'caller-rows').read_text()
                    if variant == 'same-node':
                        caller['id'] = second['id'] = 'function:caller'
                        second['line'] = 2
                    elif variant in ('distinct', 'oversized', 'escaped'):
                        second['line'] = 2
                        if variant == 'oversized':
                            caller['excerpt'] = 'x' * 2000
                        if variant == 'escaped':
                            caller['excerpt'] = '\\' * 580
                    result['summary']['direct'] = result['byDepthCounts']['1'] = 2
                    result['byDepth']['1'].append(second)
                if (home / 'split-caller-identities').exists():
                    result['byDepth']['1'] = [
                        row
                        for line in range(1, 5)
                        for row in [dict(uid=f'function:caller{line}'), dict(filePath='caller.ts', line=line)]
                    ]
                    result['summary']['direct'] = result['byDepthCounts']['1'] = 4
                if (home / 'caller-lower-bound').exists():
                    variant = (home / 'caller-lower-bound').read_text()
                    if variant == 'distinct-uids':
                        result['byDepth']['1'].extend([
                            dict(uid='function:one', filePath='caller.ts', line=2, excerpt='one()'),
                            dict(uid='function:two', filePath='caller.ts', line=2),
                            dict(uid='function:one', filePath='caller.ts', line=3),
                            dict(uid='function:three'),
                            dict(uid='function:four'),
                            dict(uid='function:five'),
                        ])
                    else:
                        result['byDepth']['1'] = [
                            dict(filePath='caller.ts', line=line, excerpt=label + '()')
                            for line in range(1, 6)
                        ]
                        if variant == 'same-uid':
                            for caller in result['byDepth']['1']:
                                caller['uid'] = 'function:one'
            if (home / 'no-excerpts').exists():
                for caller in result.get('byDepth', {}).get('1', []):
                    caller.pop('excerpt', None)
            if (home / 'lower-bound').exists():
                result['epistemic'] = 'lower-bound'
            if (home / 'large-impacts').exists():
                result['padding'] = 'x' * (600 * 1024)
            if lookup == 'function:api' and (home / 'oversized-first-impact').exists():
                result['padding'] = 'x' * (2 * 1024 * 1024)
        elif name == 'context' and 'uid' in args:
            assert not args.get('include_content')
            if args['uid'] == 'Function:caller.ts:callIt':
                result = dict(status='found', symbol=dict(uid=args['uid'], name='callIt', kind='Function',
                                                          filePath='caller.ts', startLine=2, endLine=2))
            elif local_label and args['uid'] == 'function:api':
                result = dict(status='found', symbol=dict(uid=args['uid'], name=label, kind='Function',
                                                          filePath='api.ts', startLine=1, endLine=1))
            else:
                result = {'isError': True}
        elif name in ['impact', 'context']:
            assert args.get('target', args.get('name')) == label
            assert not args.get('include_content')
            fail_context = controls / 'fail-reviewer-context'
            if name == 'context' and fail_context.exists():
                fail_context.unlink()
                print(json.dumps(dict(jsonrpc='2.0', id=request['id'], error=dict(code=-32603, message='fixture failure'))), flush=True)
                continue
            if name == 'context' and (controls / 'invalidate-on-context').exists():
                (storage / 'gitnexus.json').write_text('{}')
                (controls / 'invalidate-on-context').unlink()
            node = dict(name=label, filePath='api.ts')
            text = json.dumps({'name': label, 'head': head, 'graph': str(root), 'target': node, 'symbol': node})
            not_found = controls / 'reviewer-symbol-not-found'
            if name == 'context' and not_found.exists():
                not_found.unlink()
                text = json.dumps({'error': 'Symbol not found'})
            elif args.get('file_path') == 'bad-footer.ts' or (name == 'context' and (controls / 'bad-reviewer-footer').exists()):
                (controls / 'bad-reviewer-footer').unlink(missing_ok=True)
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
