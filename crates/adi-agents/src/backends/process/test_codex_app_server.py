"""Protocol integration tests, without credentials or model requests."""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import unittest
import tempfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('client', Path(__file__).with_name('codex_app_server.py'))
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)

SERVER = '''
import json, os, sys
for line in sys.stdin:
 v=json.loads(line); m=v['method']; p=v.get('params', {})
 if m=='initialized': continue
 if m=='initialize': r={}
 elif m=='thread/resume' and p['threadId'] in ('locked','invalid'):
  print(json.dumps({'id':v['id'],'error':{'code':-32600,'message':'thread locked already has an active writer' if p['threadId']=='locked' else 'invalid thread'}}),flush=True)
  continue
 elif m=='thread/fork':
  assert p['threadId']=='locked' and p['excludeTurns'] is True
  r={'thread':{'id':'branched'}}
 elif m=='thread/revert':
  assert p['threadId']=='saved'
  refusal={'gone':'turn not found: gone','old':'thread/revert only supports paginated threads',
           'lost':'thread not found: saved','busy':'turn busy is still running'}.get(p['beforeTurnId'])
  if refusal:
   print(json.dumps({'id':v['id'],'error':{'code':-32600,'message':refusal}}),flush=True)
   continue
  assert p['beforeTurnId']=='turn-2'
  r={}
 elif m in ('thread/start','thread/resume'): r={'thread':{'id':p.get('threadId','new')}}
 elif m=='turn/start': r={'turn':{'id':'turn-1'}}
 print(json.dumps({'id':v['id'],'result':r}),flush=True)
 if m=='turn/start':
  mode=p['input'][0]['text']
  if mode=='eof': sys.exit(0)
  if mode=='approval':
   print(json.dumps({'id':99,'method':'item/commandExecution/requestApproval','params':{}}),flush=True)
   continue
  if mode=='images':
   assert len(p['input'])==2 and p['input'][1]=={'type':'localImage','path':'/tmp/a.png'}
   assert p.get('summary')=='auto'
   mode='completed'
  own,error={},None
  if mode in ('refused','replaced'):
   if mode=='replaced': open(os.path.join(os.environ['CODEX_HOME'],'auth.json'),'w').write('a new login')
   mode,error='failed',{'message':'sign in again','codexErrorInfo':'unauthorized'}
  if mode.startswith('child-'):
   own={'threadId':p['threadId']}
   used=lambda n: {'tokenUsage':{'last':{'inputTokens':n,'cachedInputTokens':0,'outputTokens':n}}}
   sent=[
    {'method':'thread/tokenUsage/updated','params':dict(own,**used(5))},
    {'method':'item/completed','params':{'threadId':'child','item':{'id':'c1','type':'agentMessage','text':'Child'}}},
    {'method':'thread/tokenUsage/updated','params':dict(used(9),threadId='child')},
    {'method':'turn/completed','params':{'threadId':'child','turn':{'status':mode[6:]}}},
   ]
   if mode=='child-approval':
    sent=[{'id':99,'method':'item/commandExecution/requestApproval','params':{'threadId':'child'}}]
   for v in sent: print(json.dumps(v),flush=True)
   mode='completed'
  for method,params in [
   ('item/reasoning/summaryTextDelta',{'itemId':'r1','summaryIndex':0,'delta':'Think '}),
   ('item/reasoning/summaryTextDelta',{'itemId':'r1','summaryIndex':0,'delta':'hard'}),
   ('item/completed',{'item':{'id':'r1','type':'reasoning','summary':['Think hard'],'content':[]}}),
   ('item/agentMessage/delta',{'itemId':'msg','delta':'Hello'}),
   ('item/completed',{'item':{'id':'msg','type':'agentMessage','text':'Hello'}}),
   ('turn/completed',{'turn':{'status':mode,'error':error}}),
  ]:
   print(json.dumps({'method':method,'params':dict(params,**own)}),flush=True)
  # A client that took these for another thread's reads EOF here instead of waiting for ever. One
  # that answers a request must find the server still there.
  if own:
   if 'id' in sent[0]: sys.stdin.readline()
   sys.exit(0)
'''

class ProtocolTests(unittest.TestCase):
    def run_turn(self, mode='completed', thread=None, **extra):
        output = io.StringIO()
        opts = {'command': [sys.executable, '-u', '-c', SERVER], 'thread': thread or {}}
        opts.update(extra)
        try:
            with contextlib.redirect_stdout(output):
                client.run(opts, mode)
        finally:
            self.events = [json.loads(line) for line in output.getvalue().splitlines()]
        return self.events

    def test_start_stream_complete(self):
        events = self.run_turn()
        self.assertEqual(events[0]['thread_id'], 'new')
        self.assertEqual(events[1], {'type': 'turn.started', 'turn_id': 'turn-1'})
        reasoning = [e for e in events if e.get('item', {}).get('type') == 'reasoning']
        self.assertTrue(any(e['item']['text'] == 'Think hard' for e in reasoning))
        msgs = [e for e in events if e.get('item', {}).get('type') == 'agent_message']
        self.assertEqual(msgs[0]['item']['text'], 'Hello')
        self.assertEqual(events[-1]['type'], 'turn.completed')
        self.assertIsInstance(events[-1]['duration_ms'], int)

    def test_resume_revert_and_images(self):
        events = self.run_turn(
            mode='images',
            thread={'threadId': 'saved'},
            revertBeforeTurnId='turn-2',
            images=['/tmp/a.png'],
            summary='auto',
        )
        self.assertEqual(events[0]['thread_id'], 'saved')
        self.assertEqual(events[-1]['type'], 'turn.completed')

    def test_a_revert_codex_refuses_fails_the_turn(self):
        for before, asked in (('gone', False), ('old', False), ('old', True), ('lost', True),
                              ('busy', True)):
            with self.subTest(before=before, asked=asked):
                with self.assertRaisesRegex(RuntimeError, 'edited away: .*; edit the first message'):
                    self.run_turn(thread={'threadId': 'saved'}, revertBeforeTurnId=before,
                                  revertAsked=asked)
                self.assertEqual(self.events, [
                    {'type': 'thread.started', 'thread_id': 'saved'},
                    {'type': 'thread.revert_refused', 'turn_id': before},
                ])

    def test_a_revert_that_was_asked_before_may_find_its_turn_gone(self):
        events = self.run_turn(thread={'threadId': 'saved'}, revertBeforeTurnId='gone',
                               revertAsked=True)
        self.assertEqual([e['type'] for e in events[:2]], ['thread.started', 'turn.started'])
        self.assertEqual(events[-1]['type'], 'turn.completed')

    def test_resume(self):
        self.assertEqual(self.run_turn(thread={'threadId': 'saved'})[0]['thread_id'], 'saved')

    def test_locked_thread_branches_before_sending_message(self):
        events = self.run_turn(thread={'threadId': 'locked'})
        started = [e for e in events if e['type'] == 'thread.started']
        self.assertEqual(started[0]['thread_id'], 'branched')
        self.assertEqual(events[-1]['type'], 'turn.completed')

    def test_other_resume_errors_do_not_branch(self):
        with self.assertRaises(client.RpcError):
            self.run_turn(thread={'threadId': 'invalid'})

    def test_a_sub_agents_turn_neither_ends_nor_speaks_for_the_run(self):
        for thread, own in (({}, 'new'), ({'threadId': 'saved'}, 'saved'), ({'threadId': 'locked'}, 'branched')):
            for status in ('completed', 'failed'):
                with self.subTest(own=own, child=status):
                    events = self.run_turn('child-' + status, thread=thread)
                    started = [e['thread_id'] for e in events if e['type'] == 'thread.started']
                    self.assertEqual(started, [own])
                    said = [e['item']['text'] for e in events if e.get('item', {}).get('type') == 'agent_message']
                    self.assertNotIn('Child', said)
                    self.assertEqual(said[-1], 'Hello')
                    self.assertEqual(events[-1]['type'], 'turn.completed')
                    self.assertEqual(events[-1]['usage']['input_tokens'], 5)

    def test_a_sub_agents_request_is_refused_rather_than_ignored(self):
        with self.assertRaisesRegex(RuntimeError, 'interactive input'):
            self.run_turn('child-approval')

    def test_private_import_is_a_snapshot_and_preserves_existing_history(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, home = root / 'desktop', root / 'private'
            (source / 'sessions').mkdir(parents=True)
            home.mkdir()
            thread = '00000000-0000-4000-8000-000000000001'
            rollout = source / 'sessions' / ('rollout-' + thread + '.jsonl')
            rollout.write_bytes(b'{"type":"session_meta"}\npartial')
            (home / 'import-home.txt').write_text(str(source))
            with patch.dict('os.environ', {'CODEX_HOME': str(home)}):
                command = client.prepare_session(['codex', 'app-server'], {'threadId': thread})
                target = home / 'sessions' / rollout.name
                self.assertEqual(target.read_bytes(), b'{"type":"session_meta"}\n')
                self.assertIn('sqlite_home=' + json.dumps(str(home)), command)
                target.write_bytes(b'private history\n')
                client.prepare_session(['codex', 'app-server'], {'threadId': thread})
                self.assertEqual(target.read_bytes(), b'private history\n')
                self.assertTrue(rollout.read_bytes().endswith(b'partial'))

    def test_a_login_that_codex_gave_up_is_named_in_the_backends_home(self):
        for mode, of_a_backend, named in (
            ('refused', True, True),
            ('refused', False, False),
            ('replaced', True, False),
            ('failed', True, False),
        ):
            with self.subTest(mode=mode, of_a_backend=of_a_backend), tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                (home / 'auth.json').write_text('a made-up login')
                if of_a_backend:
                    (home / 'import-home.txt').write_text('/desktop')
                with patch.dict('os.environ', {'CODEX_HOME': directory}):
                    with self.assertRaisesRegex(RuntimeError, 'failed' if mode == 'failed' else 'sign in again'):
                        self.run_turn(mode)
                note = home / 'refused-auth.txt'
                self.assertEqual(note.exists(), named)
                if named:
                    self.assertEqual(note.read_text(), hashlib.sha256(b'a made-up login').hexdigest())

    def test_failures(self):
        for mode in ('failed', 'interrupted', 'eof', 'approval'):
            with self.subTest(mode=mode), self.assertRaises(RuntimeError):
                self.run_turn(mode)

if __name__ == '__main__':
    unittest.main()
