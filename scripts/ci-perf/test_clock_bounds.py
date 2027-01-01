import unittest
from clock_bounds import pair_response,intersect,bracket_hull,correlated_terminal,conservative_host_upper_bound

class ClockTests(unittest.TestCase):
    def test_original_pair_protocol_and_negative(self):
        self.assertEqual(pair_response('1000000,1700000000000000000,1000020'),(1000000,1700000000000000000,1000020))
        for line in ('READY','1,2,0','1,0,2','1,2,200000000','x,2,3'):
            with self.assertRaises(ValueError):pair_response(line)
    def test_intersection_does_not_assume_symmetric_rtt(self):
        # Asymmetric sample windows share offset 100; averaging RTT would bias them.
        b=intersect([[0,100.2,10],[20,129.8,30],[40,140.4,41]])
        self.assertAlmostEqual(b.lower,99.8)
        self.assertAlmostEqual(b.upper,100.2)
    def test_before_after_hull_and_fail_closed(self):
        b=bracket_hull([[0,100.5,1]],[[10,111.0,11]],.1,4)
        self.assertLessEqual(b.lower,99.4)
        self.assertGreaterEqual(b.upper,101.1)
        with self.assertRaises(ValueError):intersect([[0,5,1],[0,10,1]])
        with self.assertRaises(ValueError):intersect([[4,2,1]])
        with self.assertRaises(ValueError):bracket_hull([[0,100,1]],[[0,110,1]],0,4)
    def test_correlated_event_and_explicit_upper_bound(self):
        a={'browser':[[0,5.1,.2]],'device':[[0,20.1,.2]]}
        z={'browser':[[100,105.1,100.2]],'device':[[100,120.1,100.2]]}
        v=correlated_terminal(1005,1040,a,z,physical=True)
        self.assertAlmostEqual(v['center_ms'],20,places=5)
        self.assertGreater(v['uncertainty_ms'],0)
        self.assertGreater(v['upper_ms'],20)
        self.assertEqual(conservative_host_upper_bound(100,150),50)
        with self.assertRaises(ValueError):conservative_host_upper_bound(150,100)
        with self.assertRaises(ValueError):correlated_terminal(1005,1000,a,z,physical=True)
        wide={'browser':[[0,5,10]],'device':[[0,20,10]]}
        with self.assertRaises(ValueError):correlated_terminal(1005,1040,wide,wide,physical=True)
        self.assertGreater(correlated_terminal(1005,1040,wide,wide,physical=False)['uncertainty_ms'],4)

if __name__=='__main__':unittest.main()
