#!/usr/bin/env python3
"""Create workload weights from complete real daemon JUnit, never cache outcomes."""
from pathlib import Path
from collections import Counter,defaultdict
import argparse,json,subprocess,xml.etree.ElementTree as ET
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('reports',type=Path,help='Exact source baseline JUnit report directory')
p.add_argument('--source-sha',required=True,help='Reviewed baseline commit that actually produced the reports')
p.add_argument('--output',required=True,type=Path)
a=p.parse_args()
assert a.source_sha==subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
assert not subprocess.check_output(['git','status','--porcelain','--untracked-files=no'],text=True).strip()
companion='device/revisions/companion.test.ts'
status='device/revisions/status.test.ts'
capture={'apps/cli/test/native-capture.test.ts','apps/cli/test/manual-rollback.test.ts'}
retain='tools/weft-tablet/retain-native-generation.test.ts'
actual_files={str(f) for f in Path('device/revisions').glob('*.test.ts')}|capture|{retain}
observed=Counter();inventories=[];groups=defaultdict(list)
for report in sorted(a.reports.glob('*.xml')):
    root=ET.parse(report)
    inventory=Counter()
    for c in root.iter('testcase'):
        row=dict(file=c.get('file'),classname=c.get('classname',''),name=c.get('name'),line=int(c.get('line','0')))
        file=row['file']
        assert file in actual_files, f'Unexpected test {file}'
        k=tuple(row.values());inventory[k]+=1
        if c.find('skipped') is not None:continue
        assert c.find('failure') is None and c.find('error') is None, 'Baseline must pass completely'
        assert c.get('time') is not None
        row['seconds']=float(c.get('time'));observed[k]+=1
        assert row['seconds']>=0
        if file==companion:kind='companion-case';group=row['name'];assert not row['classname']
        elif file==status:kind=group='status'
        elif file in capture:kind=group='capture-rollback'
        elif file==retain:kind=group='retain'
        else:kind='revisions-file';group=file
        groups[kind,group].append(row)
    inventories.append(inventory)
assert observed and all(v==1 for v in observed.values()), 'Missing or duplicate actual outcomes'
assert {k[0] for k in observed}==actual_files, 'Baseline must cover every daemon file'
all_companion=Counter(k for k in observed if k[0]==companion)
for inventory in inventories:
    if any(k[0]==companion for k in inventory):
        assert inventory==all_companion, 'Every companion filter must enumerate the complete companion inventory'
    else:
        assert all(k in observed and v==1 for k,v in inventory.items()), 'Unexpected unexecuted case in baseline'
lanes=[(0,[]) for _ in range(8)]
weights=lambda item: sum(c['seconds'] for c in item[1])
for item in sorted(groups.items(),key=lambda i:(-weights(i),i[0])):
    i=min(range(8),key=lambda i:lanes[i][0]);w,ts=lanes[i];lanes[i]=(w+weights(item),ts+[item])
out=[]
for i,(w,ts) in enumerate(lanes):
    grouped=defaultdict(list)
    for (kind,_),cases in ts:grouped[kind]+=cases
    out.append(dict(id=i+1,estimated_case_seconds=w,tasks=[dict(kind=kind,cases=cases) for kind,cases in grouped.items()]))
plan=dict(schema=1,source_sha=a.source_sha,total_actual_cases=sum(observed.values()),lanes=out)
with a.output.open('x') as f:json.dump(plan,f,indent=2);f.write('\n')
print(f'Prepared {plan["total_actual_cases"]} exact test identities in eight lanes. No tests have run here.')
