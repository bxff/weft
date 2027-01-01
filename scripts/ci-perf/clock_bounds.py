"""Bound clock offsets using actual request/response brackets, not half-RTT assumptions.

The transferred Mako g12 runner records host-monotonic epoch, peer epoch and
host-monotonic epoch around each clock sample. Its reducer intersects each
group's bounds and takes the hull across the before/after groups to preserve
possible clock drift. Physical measurements require the original narrow
clock bounds; QEMU can report conservative upper-bound observations instead.
"""
import math
import re
from dataclasses import dataclass

@dataclass(frozen=True)
class Bounds:
    lower: float
    upper: float
    @property
    def center(self):return (self.lower+self.upper)/2
    @property
    def uncertainty(self):return (self.upper-self.lower)/2

def finite(x):
    if not isinstance(x,(int,float)) or isinstance(x,bool) or not math.isfinite(x):
        raise ValueError('invalid clock number')
    return float(x)

def pair_response(line):
    """Original source-owned clock peer output: guest monotonic/realtime/monotonic ns."""
    if not re.fullmatch(r'[0-9]+,[0-9]+,[0-9]+',line):
        raise ValueError('invalid clock peer output')
    before,real,after=map(int,line.split(','))
    if before<0 or real<=0 or after<before or after-before>100_000_000:
        raise ValueError('invalid peer monotonic bracket')
    return before,real,after

def intersect(samples,pad_ms=0,max_width_ms=None):
    if not samples:raise ValueError('empty clock sample group')
    pad_ms=finite(pad_ms)
    if pad_ms<0:raise ValueError('negative clock pad')
    lower=[];upper=[]
    for triple in samples:
        if not isinstance(triple,(list,tuple)) or len(triple)!=3:raise ValueError('invalid host/peer/host bracket')
        a,b,c=map(finite,triple)
        if a>c:raise ValueError('host clock bracket reversed')
        lower.append(b-c-pad_ms);upper.append(b-a+pad_ms)
    bound=Bounds(max(lower),min(upper))
    if bound.lower>bound.upper:raise ValueError('clock brackets do not intersect')
    if max_width_ms is not None and bound.upper-bound.lower>=max_width_ms:
        raise ValueError('clock uncertainty exceeds requested limit')
    return bound

def bracket_hull(before,after,pad_ms=0,max_width_ms=None):
    a=intersect(before,pad_ms,max_width_ms); b=intersect(after,pad_ms,max_width_ms)
    hull=Bounds(min(a.lower,b.lower),max(a.upper,b.upper))
    if max_width_ms is not None and hull.upper-hull.lower>=max_width_ms:
        raise ValueError('before/after clock drift exceeds requested limit')
    return hull

def correlated_terminal(browser_ms,guest_signal_ms,before,after,*,physical,extra_quantization_ms=.103):
    """Convert guest and browser epochs to host-time bounds, preserving uncertainty.

    The two clocks need not share an offset. This yields a center and explicit
    error, not a claimed exact synchronization or panel render measurement.
    """
    width=4 if physical else None
    b=bracket_hull(before['browser'],after['browser'],.1,width)
    d=bracket_hull(before['device'],after['device'],.002,width)
    browser_ms=finite(browser_ms);guest_signal_ms=finite(guest_signal_ms)
    quant=finite(extra_quantization_ms)
    if quant<0:raise ValueError('negative event uncertainty')
    center=guest_signal_ms-d.center-browser_ms+b.center
    uncertainty=b.uncertainty+d.uncertainty+quant
    if center+uncertainty<0:raise ValueError('D-Bus signal precedes input')
    return dict(center_ms=center,uncertainty_ms=uncertainty,lower_ms=center-uncertainty,upper_ms=center+uncertainty)

def conservative_host_upper_bound(host_terminal_before_ms,host_receipt_observed_ms):
    """A separate QEMU metric when exact cross-clock mapping is unqualified."""
    a=finite(host_terminal_before_ms);b=finite(host_receipt_observed_ms)
    if b<a:raise ValueError('receipt observation precedes terminal bracket')
    return b-a
