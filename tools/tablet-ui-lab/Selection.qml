// Original offscreen Qt test fixture. All labels, components and drawings
// belong to this owner. No package can supply QML, text, paths or coordinates.
import QtQuick

Rectangle {
    id: root
    width: 900; height: 764; color: "#f6f5f1"
    property bool locked: true
    property bool available: false
    property var selection: []
    property var preview: []
    property var ink: []
    readonly property bool comparing: preview.length > 0
    signal pick(int page)
    signal stroke(int page, real x1, real y1, real x2, real y2)
    signal pressAction()
    signal releaseAction()
    signal dismiss()
    signal unlock()

    Text {
        x: 40; y: 26; text: "RIDGE HOUSE     /     DESIGN NOTES"
        font.pixelSize: 13; font.letterSpacing: 1.7; font.weight: Font.DemiBold
    }
    Text {
        x: 38; y: 56; text: root.comparing ? "Compare drafts" : "Page overview"
        font.pixelSize: 36; font.weight: Font.DemiBold
    }
    Text {
        anchors.right: action.left; anchors.rightMargin: 22; y: 72
        text: root.comparing ? "Read only" : root.selection.length + " selected"
        font.pixelSize: 16
    }
    Rectangle {
        id: action
        objectName: "action"; x: 669; y: 58; width: 191; height: 48; radius: 24
        visible: root.comparing || root.available
        color: tap.pressed ? "#555" : "#1a1a1a"
        Text {
            anchors.centerIn: parent; text: root.comparing ? "Done" : "Compare drafts"
            font.pixelSize: 17; font.weight: Font.DemiBold; color: "white"
        }
        MouseArea {
            id: tap; anchors.fill: parent
            enabled: !root.locked
            onPressed: if (!root.comparing) root.pressAction()
            onClicked: root.comparing ? root.dismiss() : root.releaseAction()
        }
    }
    Rectangle { x: 40; y: 127; height: 1; width: 820; color: "#b8b7b4" }
    Grid {
        x: 40; y: 154; columns: root.comparing ? 2 : 3
        id: grid
        readonly property int rowsUsed: root.comparing ? root.preview.length / 2 : 2
        columnSpacing: 20; rowSpacing: 19
        Repeater {
            model: root.comparing ? root.preview : [1, 2, 3, 4, 5, 6]
            delegate: Item {
                id: sheet
                required property int modelData
                readonly property int number: modelData
                readonly property bool chosen: !root.comparing && root.selection.indexOf(number) !== -1
                objectName: "sheet" + number
                width: root.comparing ? 400 : 260
                height: Math.min(410, Math.floor(590/grid.rowsUsed) - 19)
                Rectangle {
                    width: parent.width; height: sheet.height-38; radius: 4; color: "white"
                    border.width: sheet.chosen ? 3 : 1
                    border.color: sheet.chosen ? "#161616" : "#cecdc9"
                    Canvas {
                        id: illustration
                        anchors.fill: parent; anchors.margins: 7
                        Connections { target: root; function onInkChanged() { illustration.requestPaint() } }
                        onPaint: {
                            const c = getContext("2d"), page = sheet.number
                            c.reset()
                            const scale = Math.min(width/240, height/220)
                            c.translate((width-240*scale)/2, (height-220*scale)/2)
                            c.scale(scale,scale)
                            const design = (page-1)%3, revised = page > 3
                            function line(x1,y1,x2,y2,weight=1.3) {
                                c.beginPath(); c.lineWidth=weight; c.moveTo(x1,y1); c.lineTo(x2,y2); c.stroke()
                            }
                            c.strokeStyle="#c3c3c3"
                            for (let y=36; y<190; y+=13) line(12,y,228,y,0.5)
                            c.strokeStyle="#202020"
                            const top = revised ? 66 : 77, peak = design === 1 ? 85 : 120
                            line(12,170,228,170,1.6)
                            c.fillStyle="white"; c.fillRect(46,105,148,64)
                            c.strokeRect(46,105,148,65)
                            line(34,109,peak,top,2.4); line(peak,top,206,109,2.4)
                            for (let i=0; i<3; i++) {
                                const left=57+i*46, lower=(design===2&&i!==1)||revised ? 159 : 147
                                c.fillStyle=(i===1&&design!==1) ? "#444" : "#f2f2f2"
                                c.fillRect(left,116,33,lower-116)
                                c.strokeRect(left,116,33,lower-116)
                                line(left+16,116,left+16,lower,0.8)
                                if (revised) line(left,128,left+33,128,1)
                            }
                            if (revised) for (let x=48; x<196; x+=6) line(x,105,x-3,109,0.7)
                            for (let x=22; x<214; x+=6) line(x,171,x-4,175,0.65)
                            for (let x of [25,216]) {
                                line(x,170,x,133,1)
                                for(let y=125; y<156; y+=4) line(x-(y-116)/3,y+3,x+(y-116)/3,y-2,0.9)
                            }
                            for (let s of root.ink) if (s[0]===page)
                                line(240*s[1],220*s[2],240*s[3],220*s[4],2.8)
                        }
                    }
                    Rectangle {
                        visible: sheet.chosen; width: 28; height: 28; x: parent.width-41; y: 13; radius: 14
                        color: "#181818"
                        Text { anchors.centerIn: parent; text: "✓"; color: "white"; font.pixelSize: 18 }
                    }
                    MouseArea {
                        anchors.fill: parent; enabled: !root.locked && !root.comparing
                        property point start
                        property bool tracking: false
                        onPressed: mouse => {
                            start = Qt.point(mouse.x,mouse.y)
                            tracking = true
                        }
                        onCanceled: tracking = false
                        onEnabledChanged: if (!enabled) tracking = false
                        onReleased: mouse => {
                            if (!enabled || !tracking) return
                            tracking = false
                            if (Math.abs(mouse.x-start.x)+Math.abs(mouse.y-start.y)<6)
                                root.pick(sheet.number)
                            else root.stroke(sheet.number,start.x/width,start.y/height,mouse.x/width,mouse.y/height)
                        }
                    }
                }
                Text {
                    y: sheet.height-27; font.pixelSize: 15; font.weight: Font.Medium
                    text: "0" + sheet.number + "    " + ["Courtyard", "Study", "Garden"][(sheet.number-1)%3]
                }
                Text { anchors.right: parent.right; y: sheet.height-27; font.pixelSize: 15; text: sheet.number > 3 ? "Draft B" : "Draft A" }
            }
        }
    }
    Rectangle {
        objectName: "lock"; anchors.fill: parent; visible: root.locked; color: "#f6f5f1"
        Text { anchors.centerIn: parent; text: "Open test notebook"; font.pixelSize: 28 }
        MouseArea { anchors.fill: parent; onClicked: root.unlock() }
    }
}
