import copy
import unittest
from mako_report import SCHEDULE,CORRECTNESS,MARK_OPS,MARKER,FIXTURE_BLOB,BUNDLE,envelope,normalize,render,validate_envelope
from publish_mako_report import matching_comment,publish

def raw(head='1'*40,kind='qemu',scenario='mako-mixed-g12',base=20):
    ops=SCHEDULE[scenario]
    p=dict(source_sha=head,fixture_git_blob=FIXTURE_BLOB,workload_sha256='a'*64,harness_sha256='b'*64,
           build_sha256='c'*64,firmware_sha256='d'*64,firmware_version='3.29.1.0',
           model='remarkable-paper-pro',runner_kind=kind,runner_fingerprint='e'*64,scenario=scenario,
           metric='trusted_terminal_to_dbus')
    samples=[]
    for i,op in enumerate(ops):
        gates={k:True for k in CORRECTNESS}
        gates['images']=True if op=='image' else None
        gates['anchors']=True if op=='arrow' else None
        gates['marks']=True if op in MARK_OPS else None
        samples.append(dict(index=i,operation=op,terminal_to_dbus_ms=base+i,gesture_total_ms=base+i+4,
                            clock_error_ms=.2,stages_ms={'browser':5,'transport':2,'tablet_sync':base+i-7},correctness=gates))
    return dict(schema='weft-mako-local-samples-v1',provenance=p,expected_operations=ops.copy(),samples=samples,run_correctness={'final_browser_native_reopen':True,'stock_editor_reopen':None})

class TestReport(unittest.TestCase):
    def test_exact_32_and_16_with_no_private_content(self):
        for scenario,count in (('mako-mixed-g12',32),('mako-labels-g8',16)):
            a=raw(scenario=scenario)
            result=normalize(a)
            self.assertEqual(result['actual_samples'],count)
            self.assertEqual(result['status'],'passed')
            self.assertEqual(result['correctness']['images']['applicable'],2 if count==32 else 0)
        r=envelope(raw(),raw(head='2'*40,base=10))
        text=render(r,'2'*40)
        self.assertTrue(text.startswith(MARKER))
        self.assertIn('Relative software-emulation observations only',text)
        self.assertIn('Terminal input → D-Bus median',text)
        self.assertNotIn('Physical median target',text)
        self.assertIn('-10.0 ms',text)
        self.assertIn('First gesture event',text)
    def test_physical_target_stale_missing_and_incomparable(self):
        r=envelope(raw(kind='physical'),raw(head='2'*40,kind='physical'))
        self.assertIn('Physical median target: 50 ms',render(r,'2'*40))
        self.assertIn('Stale',render(r,'3'*40))
        self.assertIn('Missing baseline',render(envelope(None,raw(head='2'*40)),'2'*40))
        self.assertIn('Missing:',render(envelope(raw(),None),'2'*40))
        r['candidate']['provenance']['firmware_sha256']='9'*64
        self.assertIn('Incomparable baseline',render(r,'2'*40))
    def test_current_pr_base_or_explicit_reviewed_baseline(self):
        r=envelope(raw(),raw(head='2'*40))
        self.assertIn('Unreviewed baseline',render(r,'2'*40,base_sha='3'*40))
        self.assertNotIn('Unreviewed baseline',render(r,'2'*40,base_sha='3'*40,reviewed_baseline='1'*40))
    def test_failures_and_incomplete_never_publish_timing(self):
        r=raw(head='2'*40);r['samples'][3]['correctness']['signed_native_bytes']=False
        q=envelope(raw(),r)
        self.assertEqual(q['candidate']['status'],'correctness_failed')
        self.assertIsNone(q['candidate']['overall'])
        self.assertIn('No performance claim',render(q,'2'*40))
        r=raw(head='2'*40);r['samples'].pop()
        self.assertEqual(normalize(r)['status'],'incomplete')
        r['expected_operations'].pop()
        with self.assertRaises(ValueError):normalize(r)
        r=raw();r['samples'][0]['private_path']='/not/published'
        with self.assertRaises(ValueError):normalize(r)
    def test_per_operation_and_run_gates_and_clock(self):
        r=raw();r['samples'][4]['correctness']['anchors']=None
        with self.assertRaises(ValueError):normalize(r)
        r=raw();r['samples'][13]['correctness']['images']=None
        with self.assertRaises(ValueError):normalize(r)
        r=raw();r['run_correctness']['final_browser_native_reopen']=False
        self.assertEqual(normalize(r)['status'],'correctness_failed')
        r=raw(kind='physical');r['samples'][0]['clock_error_ms']=None
        with self.assertRaises(ValueError):normalize(r)
        r=raw(scenario='mako-labels-g8');a=normalize(r)
        self.assertEqual(a['first_paste_ms'],20)
        self.assertEqual(a['warm_labels']['median'],28)
    def test_summary_rejects_extra_fields_or_false_status(self):
        q=envelope(raw(),raw(head='2'*40))
        q['candidate']['provenance']['path']='/private'
        with self.assertRaises(ValueError):validate_envelope(q)
        q=envelope(raw(),raw(head='2'*40));q['candidate']['correctness']['images']['passed']=1
        with self.assertRaises(ValueError):validate_envelope(q)
    def test_one_comment_can_hold_both_scenarios(self):
        a=envelope(raw(),raw(head='2'*40))
        b=envelope(raw(scenario='mako-labels-g8'),raw(head='2'*40,scenario='mako-labels-g8'))
        bundle=dict(schema=BUNDLE,comparisons=[a,b])
        text=render(bundle,'2'*40)
        self.assertEqual(text.count(MARKER),1)
        self.assertIn('mako-mixed-g12',text)
        self.assertIn('mako-labels-g8',text)
        bundle['comparisons'].append(a)
        with self.assertRaises(ValueError):validate_envelope(bundle)
    def test_sticky_create_update_noop_ignores_other_author(self):
        r=envelope(raw(),raw(head='2'*40));comments=[];writes=[]
        def api(method,path,data=None):
            if path=='/pulls/42':return dict(state='open',head={'sha':'2'*40},base={'sha':'1'*40})
            if method=='GET':return comments
            writes.append((method,path))
            if method=='POST':comments.append(dict(id=7,user={'login':'github-actions[bot]'},body=data['body']))
            else:comments[-1]['body']=data['body']
            return {}
        comments.append(dict(id=1,user={'login':'external'},body=MARKER+'\nnot ours'))
        self.assertEqual(publish(api,42,r,None),'created')
        self.assertEqual(publish(api,42,r,None),'unchanged')
        r['candidate']['provenance']['source_sha']='3'*40
        self.assertEqual(publish(api,42,r,None),'updated')
        self.assertEqual(writes,[('POST','/issues/42/comments'),('PATCH','/issues/comments/7')])
        comments.append(copy.deepcopy(comments[-1]))
        with self.assertRaises(ValueError):matching_comment(comments)

if __name__=='__main__':unittest.main()
