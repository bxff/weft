"""Read-only necessary gates for prior dense Weft trace artifacts; never labels legacy eligible."""
import argparse,bisect,collections as C,gzip,hashlib,json,math
from pathlib import Path

DT=1000/120
DURATION=2400
SLOTS=288
MINIMUM=math.ceil(.95*SLOTS)
# Raw Chrome timestamp rounding + undersampled clock, frozen BEFORE scoring.
EPS_MS=.005
DENSE=dict(headed=True,scenario='split',windowCount=2,style='notes',pens='mixed',pages=96,
           denseStrokes=10000,densePages=[1,2,96],ordinaryStrokes=120,pointsPerStroke=24,
           backgroundStrokes=41160,encodedInkBytes=16661460,fixturePages=[1,1],pathDurationMs=DURATION)
def share(a,p):
    return round(sorted(a)[math.ceil(p*len(a))-1],6) if a else None
def load_trace(path):
    with gzip.open(path,'rt') as h: return json.load(h)['traceEvents']
def fp(value):
    return hashlib.sha256(json.dumps(value,separators=(',',':'),allow_nan=False).encode()).hexdigest()

def inputs(result,sent,base,dense):
    actual=sorted(result['input']+result.get('tailInput',[]),key=lambda e:e['at'])
    filter_args=[(r.get('dx'),r.get('dy'),r.get('ctrl')) for r in actual]
    base_args=[(r.get('dx'),r.get('dy'),r.get('ctrl')) for r in sorted(base['input']+base.get('tailInput',[]),key=lambda e:e['at'])]
    settle=result.get('settleCheck') or {}
    frame=result.get('frame',[])
    backing=set()
    for r in frame:
        if r.get('p'):
            pose=json.loads(r['p'])
            backing.add((pose.get('width'),pose.get('height')))
    t0=sent[0]['shouldAt']
    matching_manifest=(len(actual)==len(base_args)==SLOTS and all(a[2]==b[2] and all(math.isfinite(x) and math.isfinite(y) and
        abs(x-y)<2e-7 for x,y in zip(a[:2],b[:2])) for a,b in zip(filter_args,base_args)))
    start=[e.get('at') for e in actual if e.get('at') is not None]
    view=result.get('viewport')
    checks={
      'denseMetaMatches':dense,'visibleThroughout':result.get('hidden') is False,
      'twoRetinaBackings':view==dict(width=896,height=1030,dpr=2) and backing=={(1792,2060)},
      'fixedHostSlotGrid':len(sent)==SLOTS and all(e['slot']==i and abs(e['shouldAt']-t0-i*DT)<.01 for i,e in enumerate(sent)),
      'trustedInputWithoutLossOrCoalescing':len(actual)==SLOTS and all(e.get('trusted') is True for e in actual) and matching_manifest,
      'exactSettledCameraAndReconstructedDeltas':settle.get('deltas')==SLOTS and settle.get('finalTargetError')==0 and
         0<=settle.get('deltaTargetError',math.inf)<1e-10 and settle.get('nonzero')==287,
      'noSampledInkPoseMismatch':result.get('samePoseMisses')==0,
    }
    return dict(checks=checks,trustedDelivered=len(actual),tailDelivered=len(result.get('tailInput',[])),
                firstDeliveredAtMs=round(start[0],3) if start else None,lastDeliveredAtMs=round(start[-1],3) if start else None,
                deliveryOffsetFromHostP95Ms=share([t-(e['shouldAt']-t0) for t,e in zip(start,sent)],.95),
                requestedWheelDigest=fp(base_args), observedWheelDigest=fp(filter_args),
                submittedExactCommits=len(result.get('commits',[])),
                unlinkedOrSupersededInputsAtLeast=max(0,settle.get('nonzero',0)-result.get('poseCommits',0)),
                requestedToExactCommitLegacyMatchedOnlyP95Ms=share(result.get('dueLatency',[]),.95),samePoseMisses=result.get('samePoseMisses'))

def audit(appfile,basefile):
    app,base=(json.loads(Path(f).read_text()) for f in (appfile,basefile))
    def zoom(x):
        run=next(r for r in x['runs'] if r['variant']=='weft')
        return next(g for g in run['gestures'] if g['phase']=='zoom')
    gesture,control=zoom(app),zoom(base)
    prefix=str(appfile)+'.weft.zoom'
    native,cal=(load_trace(prefix+x) for x in ('.trace.json.gz','.calibration.trace.json.gz'))
    assert len(gesture['results'])==len(control['results'])==2
    events=sorted(native+cal,key=lambda e:e.get('ts',0))
    marks=C.defaultdict(list)
    sink_by_ref={};submits={};shown=set(); starts={};feedback=C.defaultdict(list)
    for e in events:
        n=e.get('name')
        if n and n.startswith('weft.'):
            marks[n].append(e['ts'])
        if n=='Display::FrameDisplayed':shown.add(e['ts'])
        gp=e.get('args',{}).get('chrome_graphics_pipeline',{})
        step=gp.get('step');ref=gp.get('surface_frame_trace_id')
        if ref is not None and step=='STEP_RECEIVE_COMPOSITOR_FRAME':
            s=gp.get('frame_sink_id')
            if s:sink_by_ref[ref]=(s['frame_sink_client_id'],s['frame_sink_id'])
        if ref is not None and step=='STEP_SUBMIT_COMPOSITOR_FRAME':
            submits[ref]=e['ts']
    for e in events:
        if e.get('name')!='PipelineReporter':
            continue
        k=(e['pid'],e['tid'],str(e.get('id2',e.get('id'))))
        if e.get('ph')=='b':starts[k]=e
        elif e.get('ph')=='e' and k in starts:
            b=starts.pop(k)
            r=b.get('args',{}).get('frame_reporter',{})
            if r.get('state')!='STATE_PRESENTED_ALL' or r.get('has_missing_content'):continue
            ref=r.get('surface_frame_trace_id')
            if ref is None or ref not in sink_by_ref or ref not in submits:
                continue
            # Strict: observed Chrome feedback event at same microsecond.
            # Relaxing this does not make an association more certain.
            if e['ts'] not in shown:continue
            if not submits[ref]<=e['ts']:continue
            feedback[sink_by_ref[ref]].append((e['ts'],submits[ref],ref,r.get('display_trace_id')))
    out=[]
    dense=all(app.get(k)==v and base.get(k)==v for k,v in DENSE.items()) and not gesture['failures']
    for i,(res,base_res) in enumerate(zip(gesture['results'],control['results'])):
        def single(key):
            assert len(marks[key])==1,(key,len(marks[key]))
            return marks[key][0]
        ca,cb=(single(f'weft.calibration.{i}.{s}') for s in ('start','end'))
        ranked=sorted([(len({x[0] for x in frames if ca-1000<=x[0]<cb+33000}),sink) for sink,frames in feedback.items()],reverse=True)
        assert ranked and ranked[0][0]>=8 and (len(ranked)==1 or ranked[0][0]>ranked[1][0]+3),('ambiguous sink',i,ranked)
        sink=ranked[0][1]
        left,right=(single(f'weft.motion.{i}.{s}') for s in ('start','end'))
        assert abs((right-left)/1000-DURATION)<DT,(i,left,right)
        first,last=left,left+int(DURATION*1000)
        rows=sorted(set(f for f in feedback[sink] if first<=f[0]<last))
        ink=sorted(t for t in marks[f'weft.ink.{i}'] if first<=t<last)
        collapsed=C.defaultdict(list)
        for rec in rows:collapsed[rec[0]].append(rec)
        # Candidate browser feedback per refresh: only one per calibrated sink.
        # Legacy mark matching is strictly a UPPER BOUND, not a same-surface proof.
        best=[];latest=-1;noNew=sameMark=0
        for t,refs in sorted(collapsed.items()):
            newest=max(refs,key=lambda f:f[1])
            k=bisect.bisect_right(ink,newest[1])-1
            if k<0:noNew+=1;continue
            if k<=latest:sameMark+=1;continue
            latest=k
            best.append(t)
        gaps=[(b-a)/1000 for a,b in zip(best,best[1:])]
        p95=share(gaps,.95)
        # Separate explicit observed gap metric from fixed-slot coverage. Never pad
        # the gap distribution with infinity; separate boundary gap diagnostics.
        # Exactly DT grid, anchored to window start solely as a necessary ceiling;
        # real pass requires predeclared host slot clock bridge and causal pose seq.
        provisional_slot_ids={int((t-first)/(DT*1000)) for t in best}
        eligible=inputs(res,gesture['sent'],base_res,dense)
        out.append(dict(view=i,calibratedSink=f'{sink[0]}:{sink[1]}',input=eligible,
          legacyMotionWindowAuthoritative=False,
          uniqueCompositorFeedback=len(collapsed),eligibleReporterRows=len(rows),
          sameTimestampExtraReporterRows=len(rows)-len(collapsed),
          ambiguousTimestampsWithMultipleDistinctReferenceIds=sum(len({r[2] for r in v})>1 for v in collapsed.values()),
          observedAcceptedInkMarks=len(ink),upperBoundFreshTimestamps=len(best),
          reusedOrNoInWindowInkFeedback=sameMark+noNew,candidateMarksNeverRepresentedAtLeast=max(0,len(ink)-len(best)),
          coverageCeilingPct=round(100*len(best)/SLOTS,3),bestCaseMissingFixedOpportunities=SLOTS-len(best),
          provisionalFixedGridOccupiedSlots=len(provisional_slot_ids),
          observedFreshUpperBoundIntervalsMs=dict(p50=share(gaps,.5),p95=p95,p99=share(gaps,.99),
            max=max(gaps,default=None),overOnePeriod=sum(q>DT+EPS_MS for q in gaps),
            firstGap=(best[0]-first)/1000 if best else float(DURATION),
            lastGap=(last-best[-1])/1000 if best else float(DURATION)),
          minPerPaneCoverage=MINIMUM,
          necessaryChecks=dict(upperBoundEnoughFixedCoverage=len(best)>=MINIMUM,
                               legacyUpperBoundIntervalsWithinTarget=bool(p95 is not None and p95<=DT+EPS_MS),
                               noWorkloadInputOrSampleChange=all(eligible['checks'].values())),
          eligibleToPass=False,ineligibility='Legacy latest-marker association does not prove viz frame contains same native pixels; missing workload hash/cross-clock fixed host bounds and pose lineage.'))
    assert out[0]['calibratedSink']!=out[1]['calibratedSink']
    return dict(artifact=str(appfile),referenceInput=str(basefile),targetPeriodMs=DT,displayTimestampToleranceMs=EPS_MS,
                requestedFixedSlots=SLOTS,diagnosticOnly=True,views=out,
                result='FAIL_NECESSARY_GATES' if any(not all(x['necessaryChecks'].values()) for x in out)
                else 'NOT_PROVEN_LEGACY_METRIC')
if __name__=='__main__':
    a=argparse.ArgumentParser()
    a.add_argument('artifact',type=Path); a.add_argument('fixed_input_reference',type=Path)
    args=a.parse_args()
    print(json.dumps(audit(args.artifact,args.fixed_input_reference),indent=2,allow_nan=False))
