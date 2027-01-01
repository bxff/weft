#!/usr/bin/env python3
"""Actual released-binary daemon checks, time-balanced independent Bun processes."""
from pathlib import Path
from collections import Counter
import argparse,hashlib,json,os,re,shutil,signal,subprocess,sys,time,xml.etree.ElementTree as ET
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('--plan',required=True,type=Path);p.add_argument('--report',required=True,type=Path)
a=p.parse_args()
assert sys.platform=='linux', 'Use a dedicated isolated Linux test account/guest'
work=Path.cwd();plan=json.loads(a.plan.read_text())
assert plan['schema']==1 and plan['source_sha']==subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
assert len(plan['lanes'])==8 and plan['total_actual_cases']>0
assert not subprocess.check_output(['git','status','--porcelain','--untracked-files=no'],text=True).strip()
report=a.report.resolve();report.mkdir(mode=0o700,parents=True,exist_ok=False)
def identity(row):return tuple(row[k] for k in ('file','classname','name','line'))
expected=Counter(identity(c) for l in plan['lanes'] for t in l['tasks'] for c in t['cases'])
assert sum(expected.values())==plan['total_actual_cases'] and all(v==1 for v in expected.values())
planned_files={c['file'] for l in plan['lanes'] for t in l['tasks'] for c in t['cases']}
actual_files={str(f.relative_to(work)) for f in (work/'device/revisions').glob('*.test.ts')}|{'apps/cli/test/native-capture.test.ts','apps/cli/test/manual-rollback.test.ts','tools/weft-tablet/retain-native-generation.test.ts'}
assert planned_files==actual_files, 'Plan must cover every original daemon file'
def command(task):
    cases=task['cases'];kind=task['kind'];files=sorted({c['file'] for c in cases})
    args=['bun','test','--timeout','180000'];env={}
    if kind=='companion-case':
        assert files==['device/revisions/companion.test.ts'] and all(c['classname']=='' for c in cases)
        names=[re.sub(r'([\\.^$*+?()\[\]{}|])',r'\\\1',c['name']) for c in cases]
        args+=['-t','^(?:'+'|'.join(names)+')$']
    elif kind=='revisions-file':
        assert all(f.startswith('device/revisions/') and f.endswith('.test.ts') and Path(f).name not in ('companion.test.ts','status.test.ts') for f in files)
    elif kind=='status':
        assert files==['device/revisions/status.test.ts']
    elif kind=='capture-rollback':
        assert set(files)=={'apps/cli/test/native-capture.test.ts','apps/cli/test/manual-rollback.test.ts'}
        args=['bun','test'];env['WEFT_RMSYNCD']=str(work/'device/target/release/rmsyncd')
    elif kind=='retain':
        assert files==['tools/weft-tablet/retain-native-generation.test.ts']
        args=['bun','--no-env-file','test'];env['WEFT_RMSYNCD']=str(work/'device/target/release/rmsyncd')
    else:raise ValueError(kind)
    return args,files,env
def mem():
    m={line.split(':')[0]:int(line.split()[1]) for line in Path('/proc/meminfo').read_text().splitlines() if re.match(r'^\w+:\s+\d+ kB',line)}
    return dict(available_mib=m['MemAvailable']/1024,swap_used_mib=(m['SwapTotal']-m['SwapFree'])/1024,
                free_gib=shutil.disk_usage('/').free/(1<<30),load=os.getloadavg()[0])
before={x.name for x in Path('/tmp').glob('weft-*')}
initial=mem()
if initial['available_mib']<3500 or initial['free_gib']<2.0:
    raise SystemExit('Insufficient verified guest headroom for eight independent lanes')
lanes={l['id']:[] for l in plan['lanes']}
for l in plan['lanes']:
    for i,task in enumerate(l['tasks']):
        cmd,files,env=command(task)
        name=f"lane-{l['id']}-{i+1}-{task['kind']}"
        xml=report/(name+'.xml')
        lanes[l['id']].append(dict(name=name,cmd=cmd+['--reporter=junit','--reporter-outfile='+str(xml)]+files,
            env=env,expected=Counter(identity(c) for c in task['cases']),xml=xml,status='pending'))
start=time.monotonic();running={};history=[initial];actual=Counter();outcomes=Counter();durations={}
def write(final=False):
    rows=[]
    for lane,tasks in lanes.items():
        for t in tasks:rows.append({k:v for k,v in t.items() if k not in ('expected','xml','env')}|{'expected_cases':sum(t['expected'].values()),'lane':lane})
    obj=dict(source_sha=plan['source_sha'],plan_sha256=hashlib.sha256(a.plan.read_bytes()).hexdigest(),
        elapsed_seconds=round(time.monotonic()-start,3),expected_cases=sum(expected.values()),actual_cases=sum(actual.values()),
        missing=list((expected-actual).items()),extra=list((actual-expected).items()),outcomes=dict(outcomes),
        case_seconds=round(sum(durations.values()),3),tasks=rows,resources=history,final=final,
        leaked_temp_dirs=sorted({x.name for x in Path('/tmp').glob('weft-*')}-before))
    (report/'result.json').write_text(json.dumps(obj,indent=2)+'\n')
    return obj
def finish(t,rc):
    count=Counter();status=Counter();enumerated=Counter()
    if t['xml'].is_file():
        try:root=ET.parse(t['xml'])
        except ET.ParseError as exc:
            root=ET.Element('invalid');t['parse_error']=str(exc)
        for case in root.iter('testcase'):
            # ElementTree attribute access is via .get(); no test result substitution.
            k=(case.get('file'),case.get('classname',''),case.get('name'),int(case.get('line','0')))
            enumerated[k]+=1
            if case.find('skipped') is not None:continue
            result='fail' if case.find('failure') is not None or case.find('error') is not None else 'pass'
            count[k]+=1;status[result]+=1;durations[k]=float(case.get('time','0'))
    actual.update(count);outcomes.update(status)
    all_companion=Counter(k for k in expected if k[0]=='device/revisions/companion.test.ts')
    complete_inventory=(enumerated==all_companion if 'companion-case' in t['name'] else enumerated==t['expected'])
    t['complete_inventory']=complete_inventory
    t.update(exit_code=rc,actual_cases=sum(count.values()),outcomes=dict(status),duration=round(time.monotonic()-t['started'],3),
        status='pass' if rc==0 and complete_inventory and count==t['expected'] and not status['fail'] else 'fail')
    print('TASK',t['name'],t['status'],t['actual_cases'],t['duration'],flush=True)
def stop(*args):
    for lane,(t,proc) in running.items():
        try:os.killpg(proc.pid,signal.SIGTERM)
        except ProcessLookupError:pass
    for lane,(t,proc) in running.items():
        try:proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            try:os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError:pass
        t['status']='resource-aborted';t['exit_code']=proc.returncode
    running.clear()
    for tasks in lanes.values():
        for t in tasks:
            if t['status']=='pending':t['status']='not_run'
    time.sleep(4);write(True);raise SystemExit(1)
signal.signal(signal.SIGINT,stop);signal.signal(signal.SIGTERM,stop)
bad=0;next_check=time.monotonic()+2
while any(t['status']=='pending' for tasks in lanes.values() for t in tasks) or running:
    for lane,(t,proc) in list(running.items()):
        rc=proc.poll()
        if rc is None:continue
        finish(t,rc);del running[lane];write()
    if time.monotonic()>=next_check:
        m=mem();history.append(m);next_check=time.monotonic()+2
        okay=m['available_mib']>=1000 and m['free_gib']>=1.5 and m['swap_used_mib']-initial['swap_used_mib']<64
        bad=0 if okay else bad+1
        if bad>=2:print('Resource guard',m,flush=True);stop()
        write()
    if not bad:
        for lane,tasks in lanes.items():
            if lane in running:continue
            t=next((t for t in tasks if t['status']=='pending'),None)
            if t is None:continue
            t.update(status='running',started=time.monotonic())
            with (report/(t['name']+'.log')).open('wb') as f:
                proc=subprocess.Popen(t['cmd'],env=dict(os.environ,**t['env']),stdout=f,stderr=subprocess.STDOUT,start_new_session=True)
            running[lane]=(t,proc);time.sleep(.15)
    time.sleep(.2)
# No arbitrary successful-run sleep: wait for the actual cleanup condition.
# The exact public guest is reserved solely for this job. All Bun children
# were waited above; independently check for surviving native/PG processes
# and new temp fixtures, including no cached test results.
deadline=time.monotonic()+4
while True:
    leftovers=sorted({x.name for x in Path('/tmp').glob('weft-*')}-before)
    own_processes=subprocess.check_output(['ps','-u',str(os.getuid()),'-o','comm='],text=True).splitlines()
    live=[q.strip() for q in own_processes if q.strip() in ('bun','bunx','node','rmsyncd','postgres','pg_ctl','pg_basebackup','pg_dump','pg_restore')]
    if not leftovers and not live: break
    if time.monotonic()>=deadline:
        write(True);raise SystemExit(f'Leaked fixture files/processes: {leftovers} / {live}')
    time.sleep(.1)
result=write(True)
print('DAEMON_SHARDED_RESULT',json.dumps({k:result[k] for k in ('elapsed_seconds','expected_cases','actual_cases','outcomes','case_seconds','leaked_temp_dirs')}),flush=True)
if result['missing'] or result['extra'] or result['outcomes'].get('fail') or result['leaked_temp_dirs'] or not all(t['status']=='pass' for tasks in lanes.values() for t in tasks):raise SystemExit(1)
