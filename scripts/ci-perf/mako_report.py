#!/usr/bin/env python3
"""Aggregate private benchmark samples into a strictly sanitized PR summary.

This module does not run a benchmark or contact GitHub. QEMU observations
are relative-only and never represented as physical latency.
"""
import argparse
import json
import math
import statistics
import re
from pathlib import Path

SCHEMA='weft-mako-perf-report-v1'
BUNDLE='weft-mako-perf-report-bundle-v1'
FIXTURE_BLOB='726681bff5560a839969e3c499d55a13a98be3f8'
MARKER='<!-- weft-mako-perf-ci:v1 -->'
COMMIT=re.compile(r'[0-9a-f]{40}')
SHA=re.compile(r'[0-9a-f]{64}')
VER=re.compile(r'[0-9]+(?:\.[0-9]+){3}')
MODELS={'remarkable-1','remarkable-2','remarkable-paper-pro','remarkable-paper-pro-move','remarkable-paper-pure'}
STAGES=('browser','transport','upload','relay','notify_read','tablet_sync','dbus','receiver_get','receiver_decode','receiver_verify','receiver_accept','receiver_persist','receiver_check','receiver_queue','receiver_prepare','receiver_preflight','receiver_stage','receiver_publish','receiver_certify','receiver_post_check','receiver_notify')
CORRECTNESS=('signed_native_bytes','geometry','anchors','marks','images','ledger_integrity')
RUN_CORRECTNESS=('final_browser_native_reopen','stock_editor_reopen')
SCENARIOS={'mako-mixed-g12','mako-labels-g8'}
OPERATIONS={'paste','pen','highlighter','line','arrow','rectangle','move','resize','duplicate','delete','undo','redo','erase','image','text','format','label'}
MARK_OPS=OPERATIONS-{'image'}
KINDS={'physical','qemu'}
METRICS={'trusted_terminal_to_dbus','trusted_terminal_to_dbus_upper_bound'}
MIXED_OPS=['paste','pen','highlighter','line','arrow','rectangle','move','resize','duplicate','delete','undo','redo','erase','image','text','format']*2
SCHEDULE={'mako-mixed-g12':MIXED_OPS,'mako-labels-g8':['paste']*16}  # includes the first new-author paste, matching the published benchmark

def require(condition, message):
    if not condition:raise ValueError(message)

def keys(obj, expected, message):
    require(isinstance(obj,dict) and set(obj)==set(expected),message)

def duration(value):
    require(isinstance(value,(int,float)) and not isinstance(value,bool) and math.isfinite(value) and 0<=value<=600_000,
            'invalid bounded timing')
    return float(value)

def stats(values):
    require(bool(values),'cannot aggregate an empty sample set')
    values=sorted(duration(v) for v in values)
    return dict(median=round(statistics.median(values),3),p95=round(values[math.ceil(.95*len(values))-1],3))

def metadata(value):
    keys(value,('source_sha','fixture_git_blob','workload_sha256','harness_sha256','build_sha256',
        'firmware_sha256','firmware_version','model','runner_kind','runner_fingerprint','scenario','metric'),
        'invalid provenance fields')
    require(COMMIT.fullmatch(value['source_sha']) and value['fixture_git_blob']==FIXTURE_BLOB,'invalid source/fixture identity')
    for k in ('workload_sha256','harness_sha256','build_sha256','firmware_sha256','runner_fingerprint'):
        require(SHA.fullmatch(value[k]),'invalid hash: '+k)
    require(VER.fullmatch(value['firmware_version']) and value['model'] in MODELS,'invalid model/firmware')
    require(value['scenario'] in SCENARIOS and value['runner_kind'] in KINDS and value['metric'] in METRICS,'invalid benchmark identity')
    require(value['runner_kind']!='physical' or value['metric']=='trusted_terminal_to_dbus','physical metric must be event-derived')
    return dict(value)

def normalize(raw):
    """Only accept the explicit local reducer contract, not raw logs or paths."""
    keys(raw,('schema','provenance','expected_operations','samples','run_correctness'),'invalid normalized input fields')
    require(raw['schema']=='weft-mako-local-samples-v1','unsupported local sample schema')
    p=metadata(raw['provenance'])
    ops=raw['expected_operations']
    require(ops==SCHEDULE[p['scenario']],'invalid or shortened pinned workload operation schedule')
    run=raw['run_correctness']
    keys(run,RUN_CORRECTNESS,'invalid final run correctness gates')
    require(type(run['final_browser_native_reopen']) is bool and
            (run['stock_editor_reopen'] is None or type(run['stock_editor_reopen']) is bool),'invalid run gate state')
    samples=raw['samples']
    require(isinstance(samples,list) and len(samples)<=len(ops),'invalid sample count')
    totals=[]; by_index={}; gestures=[]; errors=[]; stages={k:[] for k in STAGES}; counts={k:dict(passed=0,applicable=0) for k in CORRECTNESS}; seen=[]
    for s in samples:
        keys(s,('index','operation','terminal_to_dbus_ms','gesture_total_ms','clock_error_ms','stages_ms','correctness'),'invalid sample fields')
        i=s['index']; require(isinstance(i,int) and not isinstance(i,bool) and 0<=i<len(ops) and i not in seen,'duplicate or invalid sample index')
        require(s['operation']==ops[i],'sample operation differs from pinned schedule')
        seen.append(i);totals.append(duration(s['terminal_to_dbus_ms']));by_index[i]=totals[-1]
        if s['gesture_total_ms'] is not None:
            g=duration(s['gesture_total_ms']);require(g>=totals[-1],'gesture total must include terminal interval');gestures.append(g)
        if p['runner_kind']=='physical':
            require(s['clock_error_ms'] is not None,'physical event-derived sample requires measured clock uncertainty')
        if s['clock_error_ms'] is not None:errors.append(duration(s['clock_error_ms']))
        keys(s['correctness'],CORRECTNESS,'correctness checks must include all required gates')
        for k,v in s['correctness'].items():
            required=(k in ('signed_native_bytes','geometry','ledger_integrity') or
                      k=='marks' and ops[i] in MARK_OPS or k=='anchors' and ops[i]=='arrow' or
                      k=='images' and ops[i]=='image')
            require(type(v) is bool if required else v is None,'missing required or invalid inapplicable per-operation correctness gate')
            if v is not None:
                counts[k]['applicable']+=1
                counts[k]['passed']+=int(v)
        require(isinstance(s['stages_ms'],dict) and set(s['stages_ms'])<=set(STAGES),'unknown stage')
        for k,v in s['stages_ms'].items():stages[k].append(duration(v))
    ready=len(samples)==len(ops) and sorted(seen)==list(range(len(ops)))
    required={'signed_native_bytes':len(ops),'geometry':len(ops),'ledger_integrity':len(ops),
              'marks':sum(x in MARK_OPS for x in ops),'anchors':sum(x=='arrow' for x in ops),'images':sum(x=='image' for x in ops)}
    correct=(ready and run['final_browser_native_reopen'] and run['stock_editor_reopen'] is not False
             and all(v['passed']==v['applicable']==required[k] for k,v in counts.items()))
    status='passed' if correct else 'correctness_failed' if ready else 'incomplete'
    # Only counts, hashes, controlled labels and aggregate values leave the machine.
    return dict(provenance=p,expected_samples=len(ops),actual_samples=len(samples),
        status=status,correctness=counts,run_correctness=run,overall=stats(totals) if correct else None,
        first_paste_ms=round(by_index[0],3) if correct and p['scenario']=='mako-labels-g8' else None,
        warm_labels=stats([by_index[i] for i in range(1,len(ops))]) if correct and p['scenario']=='mako-labels-g8' else None,
        gesture_total=stats(gestures) if correct and len(gestures)==len(ops) else None,
        clock_error=stats(errors) if correct and len(errors)==len(ops) else None,
        stages={k:dict(samples=len(v),**stats(v)) for k,v in stages.items() if v and correct})

def validate_summary(s):
    keys(s,('provenance','expected_samples','actual_samples','status','correctness','run_correctness','overall','first_paste_ms','warm_labels','gesture_total','clock_error','stages'),'invalid sanitized summary')
    metadata(s['provenance'])
    n=s['expected_samples']; a=s['actual_samples']
    require(type(n) is int and type(a) is int and n==len(SCHEDULE[s['provenance']['scenario']]) and 0<=a<=n,'invalid sample count')
    keys(s['correctness'],CORRECTNESS,'invalid correctness counts')
    run=s['run_correctness'];keys(run,RUN_CORRECTNESS,'invalid final run gates')
    require(type(run['final_browser_native_reopen']) is bool and
            (run['stock_editor_reopen'] is None or type(run['stock_editor_reopen']) is bool),'invalid run gate state')
    for v in s['correctness'].values():
        keys(v,('passed','applicable'),'invalid correctness count fields')
        require(type(v['passed']) is int and type(v['applicable']) is int and 0<=v['passed']<=v['applicable']<=a,'invalid correctness count')
    require(s['status'] in ('passed','correctness_failed','incomplete'),'invalid result status')
    ops=SCHEDULE[s['provenance']['scenario']]
    required={'signed_native_bytes':n,'geometry':n,'ledger_integrity':n,
              'marks':sum(x in MARK_OPS for x in ops),'anchors':sum(x=='arrow' for x in ops),'images':sum(x=='image' for x in ops)}
    good=(a==n and run['final_browser_native_reopen'] and run['stock_editor_reopen'] is not False and
          all(v['passed']==v['applicable']==required[k] for k,v in s['correctness'].items()))
    require(s['status']==('passed' if good else 'correctness_failed' if a==n else 'incomplete'),'correctness/status contradiction')
    if not good:
        require(s['overall'] is None and s['first_paste_ms'] is None and s['warm_labels'] is None and s['gesture_total'] is None and s['clock_error'] is None and s['stages']=={},'do not report timing on incomplete or correctness-failed result')
        return
    keys(s['overall'],('median','p95'),'invalid aggregate')
    for v in s['overall'].values():duration(v)
    require(s['overall']['p95']>=s['overall']['median'],'invalid p95')
    if s['provenance']['scenario']=='mako-labels-g8':
        duration(s['first_paste_ms']);keys(s['warm_labels'],('median','p95'),'invalid warm labels timing')
        require(duration(s['warm_labels']['p95'])>=duration(s['warm_labels']['median']),'invalid warm labels p95')
    else:require(s['first_paste_ms'] is None and s['warm_labels'] is None,'unexpected labels-only timing')
    if s['provenance']['runner_kind']=='physical':require(s['clock_error'] is not None,'physical report missing clock uncertainty')
    for k in ('gesture_total','clock_error'):
        if s[k] is not None:
            keys(s[k],('median','p95'),'invalid supplemental timing aggregate')
            require(duration(s[k]['p95'])>=duration(s[k]['median']),'invalid supplemental p95')
    require(isinstance(s['stages'],dict) and set(s['stages'])<=set(STAGES),'unknown stage in summary')
    for v in s['stages'].values():
        keys(v,('samples','median','p95'),'invalid stage aggregate')
        require(type(v['samples']) is int and 1<=v['samples']<=a,'invalid stage coverage')
        require(duration(v['p95'])>=duration(v['median']),'invalid stage p95')

def comparable(a,b):
    x,y=a['provenance'],b['provenance']
    # Builds/source commits deliberately differ in an A/B comparison.
    dimensions=('fixture_git_blob','workload_sha256','harness_sha256','firmware_sha256','firmware_version',
                'model','runner_kind','runner_fingerprint','scenario','metric')
    return all(x[k]==y[k] for k in dimensions) and a['expected_samples']==b['expected_samples']

def envelope(baseline,candidate):
    result=dict(schema=SCHEMA,baseline=normalize(baseline) if baseline is not None else None,
                candidate=normalize(candidate) if candidate is not None else None)
    validate_envelope(result);return result

def validate_envelope(r):
    if r.get('schema')==BUNDLE:
        keys(r,('schema','comparisons'),'unexpected bundle fields')
        require(isinstance(r['comparisons'],list) and 1<=len(r['comparisons'])<=10,'invalid comparison bundle')
        identities=set()
        for comparison in r['comparisons']:
            require(comparison.get('schema')==SCHEMA,'nested or invalid comparison')
            validate_envelope(comparison)
            value=comparison['candidate'] or comparison['baseline']
            require(value is not None,'empty bundled comparison')
            p=value['provenance']
            identity=(p['scenario'],p['model'],p['runner_kind'],p['firmware_sha256'])
            require(identity not in identities,'duplicate comparison identity')
            identities.add(identity)
        return
    keys(r,('schema','baseline','candidate'),'unexpected report fields')
    require(r['schema']==SCHEMA,'invalid report schema')
    for k in ('baseline','candidate'):
        if r[k] is not None:validate_summary(r[k])


def ms(x):
    return f'{x:.1f} ms'
def delta(x,y):
    if x==0:return f'{y-x:+.1f} ms'
    return f'{y-x:+.1f} ms ({(y-x)*100/x:+.1f}%)'

def render(r, current_head, base_sha=None, reviewed_baseline=None):
    validate_envelope(r)
    require(COMMIT.fullmatch(current_head),'invalid current PR head')
    for pin in (base_sha,reviewed_baseline):
        require(pin is None or COMMIT.fullmatch(pin),'invalid reviewed comparison baseline')
    if r['schema']==BUNDLE:
        parts=[MARKER,'### Weft Mako performance CI']
        for item in r['comparisons']:
            p=(item['candidate'] or item['baseline'])['provenance']
            parts+=['',f'#### {p["scenario"]} / {p["model"]} / {p["runner_kind"]}','',
                    '\n'.join(render(item,current_head,base_sha,reviewed_baseline).splitlines()[3:])]
        return '\n'.join(parts)
    b,c=r['baseline'],r['candidate']
    lines=[MARKER,'### Weft Mako performance CI','']
    if c is None:return '\n'.join(lines+['**Missing:** no candidate benchmark result.'])
    cp=c['provenance']
    if cp['source_sha']!=current_head:
        return '\n'.join(lines+[f'**Stale:** measured candidate `{cp["source_sha"][:12]}` does not match current PR head `{current_head[:12]}`. Re-run before comparing.'])
    lines += [f'{cp["scenario"]} · {cp["model"]} · firmware {cp["firmware_version"]} (`{cp["firmware_sha256"][:12]}`)',
              f'Fixture `{cp["fixture_git_blob"][:12]}` · workload `{cp["workload_sha256"][:12]}` · candidate `{cp["source_sha"][:12]}`',
              f'**{"Relative software-emulation observations only (not physical latency)." if cp["runner_kind"]=="qemu" else "Physical trusted terminal browser event to tablet D-Bus (editor render excluded)."}**','',
              f'Candidate: {c["actual_samples"]}/{c["expected_samples"]} samples, **{c["status"].replace("_"," ")}**.']
    if c['status']!='passed':
        lines += ['No performance claim: at least one correctness gate failed or coverage is incomplete.','',
                 '| Correctness gate | Passed / expected |','|---|---:|']
        lines += [f'| {k.replace("_"," ")} | {v["passed"]}/{v["applicable"]} |' for k,v in c['correctness'].items()]
        return '\n'.join(lines)
    if b is None:
        return '\n'.join(lines+['','**Missing baseline:** comparison withheld.'])
    if base_sha is not None and b['provenance']['source_sha'] not in (base_sha,reviewed_baseline):
        return '\n'.join(lines+['','**Unreviewed baseline:** not the current PR base or explicitly reviewed comparison commit. No delta asserted.'])
    if b['status']!='passed' or not comparable(b,c):
        return '\n'.join(lines+['','**Incomparable baseline:** exact workload, firmware, runner and correctness must match. No delta asserted.'])
    lines += [f'Baseline: `{b["provenance"]["source_sha"][:12]}`, {b["actual_samples"]}/{b["expected_samples"]} samples; all correctness gates passed.','',
              '| Metric | Baseline | Candidate | Change |','|---|---:|---:|---:|']
    metric_label='Terminal input → D-Bus' + (' upper bound' if cp['metric'].endswith('_upper_bound') else '')
    for key in ('median','p95'):
        x,y=b['overall'][key],c['overall'][key]
        lines.append(f'| {metric_label} {key} | {ms(x)} | {ms(y)} | {delta(x,y)} |')
    if b['first_paste_ms'] is not None and c['first_paste_ms'] is not None:
        x,y=b['first_paste_ms'],c['first_paste_ms']
        lines.append(f'| First paste (included above) | {ms(x)} | {ms(y)} | {delta(x,y)} |')
        for key in ('median','p95'):
            x,y=b['warm_labels'][key],c['warm_labels'][key]
            lines.append(f'| Subsequent 15 labels {key} | {ms(x)} | {ms(y)} | {delta(x,y)} |')
    if b['gesture_total'] is not None and c['gesture_total'] is not None:
        for key in ('median','p95'):
            x,y=b['gesture_total'][key],c['gesture_total'][key]
            lines.append(f'| First gesture event → D-Bus {key} | {ms(x)} | {ms(y)} | {delta(x,y)} |')
    if b['clock_error'] is not None and c['clock_error'] is not None:
        lines.append(f'| Clock correlation uncertainty p95 | {ms(b["clock_error"]["p95"])} | {ms(c["clock_error"]["p95"])} | — |')
    for k in STAGES:
        if k not in b['stages'] or k not in c['stages']:continue
        x,y=b['stages'][k],c['stages'][k]
        if x['samples']!=b['actual_samples'] or y['samples']!=c['actual_samples']:continue
        lines.append(f'| {k.replace("_"," ")} median | {ms(x["median"])} | {ms(y["median"])} | {delta(x["median"],y["median"])} |')
        lines.append(f'| {k.replace("_"," ")} p95 | {ms(x["p95"])} | {ms(y["p95"])} | {delta(x["p95"],y["p95"])} |')
    stock=c['run_correctness']['stock_editor_reopen']
    lines += ['',f'Actual stock editor reopen: {"passed" if stock is True else "not measured" if stock is None else "failed"} (separate from receiver timing).']
    if cp['runner_kind']=='physical':
        lines += ['','Physical median target: 50 ms before D-Bus (browser/transport/relay 25 ms + tablet sync 25 ms).']
    lines += ['','Stage medians and p95s are calculated separately, not summed. Final browser-native byte-exact reopen is a separate run-level gate; inapplicable per-sample checks do not count as passed. No private raw page content, identifiers or traces published. This is a private test result, not GitHub-hosted deployment provenance.']
    return '\n'.join(lines)

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--baseline',type=Path);p.add_argument('--candidate',type=Path)
    p.add_argument('--summary',type=Path);p.add_argument('--current-head')
    a=p.parse_args()
    if a.summary:
        r=json.loads(a.summary.read_text())
    else:
        r=envelope(json.loads(a.baseline.read_text()) if a.baseline else None,
                   json.loads(a.candidate.read_text()) if a.candidate else None)
    if a.current_head:print(render(r,a.current_head))
    else:print(json.dumps(r,separators=(',',':')))

if __name__=='__main__':main()
