import { Schema as S } from 'effect'
import type { Point } from '../../../packages/rm-format/src/index'
import type { pens } from './planner'

export class InputError extends Error {}

const positive = S.Finite.check(S.isGreaterThan(0))
export const tiltAngle = S.Finite.check(S.isBetween({ minimum: -Math.PI / 2, maximum: Math.PI / 2 }))
export const thicknessScale = positive.check(S.isLessThanOrEqualTo(10))
export const penSettings = {
    thicknessScale, speedScale: S.optionalKey(positive),
    zoom: S.optionalKey(positive), rightHandMode: S.optionalKey(S.Boolean),
    rotationDegrees: S.optionalKey(S.Finite.check(S.isBetween({ minimum: -360, maximum: 360 }))),
}

export function usesTilt(brush: keyof typeof pens) {
    return ['pencil', 'marker', 'paintbrush', 'calligraphy'].includes(brush)
}

// Each stroke starts with fresh state. Some pens filter the previous input,
// while others use the quantized output of the preceding sample.
export function stylusSampler(brush: keyof typeof pens, config: S.Struct.Type<typeof penSettings>) {
    const { thicknessScale: t, speedScale, zoom, rightHandMode, rotationDegrees } = config
    if ((brush === 'paintbrush') !== (zoom !== undefined)) {
        throw new InputError('Supply zoom only for paintbrush.')
    }
    if ((brush === 'calligraphy') !== (rightHandMode !== undefined) ||
        (brush === 'calligraphy') !== (rotationDegrees !== undefined)) {
        throw new InputError('Supply rightHandMode and rotationDegrees only for calligraphy.')
    }

    const scaled = t > 1 ? t / 1.35 : t
    const average = brush === 'paintbrush' || brush === 'fineliner' || brush === 'highlighter'
    let priorPressure = 0, priorDirection = 0, priorSpeed = 0
    return (x: number, y: number, input: {
        pressure: number, speed: number | undefined, tiltX: number | undefined, tiltY: number | undefined,
    }, prev: Point | undefined): Point => {
        const { pressure: raw, tiltX, tiltY } = input
        const tilt = tiltX === undefined ? 0 : Math.min(1, Math.atan(Math.hypot(Math.tan(tiltX), Math.tan(tiltY!))))
        const dx = prev ? x - prev.x : 0, dy = prev ? y - prev.y : 0
        const heading = Math.atan2(dy, dx)
        let direction = heading < 0 ? heading + 6.2832 : heading
        let speed = input.speed ?? Math.hypot(dx, dy) * (speedScale ?? 1)
        let pressure = raw
        if (average) {
            const previousSpeed = priorSpeed, previousDirection = priorDirection
            priorSpeed = speed
            priorDirection = direction
            speed = (speed + previousSpeed) / 2
            direction = (direction + previousDirection) / 2
            if (prev) pressure = (raw + priorPressure) / 2
            priorPressure = raw
        }

        let width: number
        switch (brush) {
            case 'mechanicalPencil':
                width = 4 * scaled
                pressure = 0.7 + 0.3 * raw * raw * (3 - 2 * raw)
                break
            case 'pencil': {
                if (prev) pressure = 0.8 * (prev.pressure / 255) + 0.2 * raw
                const slope = Math.max(0, Math.min(1, (tilt - 0.5236) / 0.43633))
                width = t * (2 + pressure + 15 * slope ** 4)
                break
            }
            case 'ballpoint':
                width = scaled * Math.max(2, 3 * pressure)
                break
            case 'marker':
                width = t * (2.5 + 10 * tilt ** 2 * (0.5 + 0.5 * pressure))
                break
            case 'shader':
                if (prev) speed = 0.9 * (prev.speed / 4) + 0.1 * speed
                width = (10 * t + 2) * (0.33333 + 0.66667 * Math.max(0, Math.min(1, (pressure - 0.1) / 0.2)))
                break
            case 'paintbrush':
                pressure = Math.max(0.25, pressure * Math.max(0.5, 1 - speed / zoom! / 100))
                width = Math.max(2, t * Math.max(2, 4.5 * (Math.hypot(tiltX!, tiltY!) ** 4 + pressure ** 4.5)))
                break
            case 'calligraphy': {
                const bias = ((rightHandMode ? 40 : 170) + rotationDegrees!) * 3.1416 / 180
                const angle = direction - Math.atan2(Math.sin(tiltY!), Math.sin(tiltX!)) - (1.5708 - bias)
                const wrapped = Math.atan2(Math.sin(angle), Math.cos(angle))
                width = Math.max(1.5, t * (1 + 4.5 * Math.max(0, 1 - Math.abs(wrapped) / 1.0472) * pressure))
                if (prev) width = 0.75 * (prev.width / 4) + 0.25 * width
                break
            }
            case 'fineliner':
                width = Math.max(2, 2 * t)
                break
            case 'highlighter':
                width = Math.max(2, 30 * t)
                break
        }
        if (!(width >= 0.25 && width <= 65535 / 4 && speed >= 0 && speed <= 65535 / 4)) {
            throw new InputError('Pen output exceeds the supported width or speed range.')
        }
        return { x, y, pressure: Math.round(pressure * 255), width: Math.round(width * 4),
            speed: Math.round(speed * 4), direction: Math.round(255 * direction / 6.2832) }
    }
}
