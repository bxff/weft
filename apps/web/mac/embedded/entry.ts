import '../../src/app.css'
import { receivePage } from '../frame-guest'
import { localPeer } from '../frame-port'

if (window !== parent) {
    receivePage(document.getElementById('canvas')!, document.getElementById('menu')!, localPeer())
}
