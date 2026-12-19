import { describe, expect, it } from 'vitest';
import { BDA, rw, ww } from '../src/bios/bda.js';
import { clearKeyboardQueue, enqueueKey, int16, readKeyboardQueue } from '../src/bios/int16.js';
import { KeyboardDevice } from '../src/devices/KeyboardDevice.js';
import { makeMachine } from './helpers.js';

describe('BIOS keyboard queue display', () => {
    it('shows pending keys in order and removes keys consumed by INT 16h', () => {
        const e = makeMachine();
        expect(readKeyboardQueue(e)).toEqual([]);
        enqueueKey(e, 0x61, 0x1E);
        enqueueKey(e, 0x62, 0x30);
        expect(readKeyboardQueue(e)).toEqual([{ char: 0x61, scan: 0x1E }, { char: 0x62, scan: 0x30 }]);
        e.reg.AX = 0;
        int16(e);
        expect(e.reg.AX).toBe(0x1E61);
        expect(readKeyboardQueue(e)).toEqual([{ char: 0x62, scan: 0x30 }]);
    });

    it('handles a full queue and wraparound', () => {
        const e = makeMachine();
        for (let i = 0; i < 15; i++) expect(enqueueKey(e, i, i + 1)).toBe(true);
        expect(enqueueKey(e, 99, 99)).toBe(false);
        for (let i = 0; i < 4; i++) { e.reg.AX = 0; int16(e); }
        for (let i = 15; i < 19; i++) expect(enqueueKey(e, i, i + 1)).toBe(true);
        expect(readKeyboardQueue(e)).toEqual(Array.from({ length: 15 }, (_, i) => ({ char: i + 4, scan: i + 5 })));
    });

    it('clears only the BIOS queue and rejects invalid pointers', () => {
        const e = makeMachine();
        const controller = new KeyboardDevice();
        controller.pushScancode(0x1E);
        enqueueKey(e, 0x61, 0x1E);
        expect(clearKeyboardQueue(e)).toBe(true);
        expect(readKeyboardQueue(e)).toEqual([]);
        expect(controller.scanQueue).toEqual([0x1E]);
        ww(e, BDA.KBD_HEAD, 0x1F);
        expect(readKeyboardQueue(e)).toBeNull();
        const tail = rw(e, BDA.KBD_TAIL);
        expect(clearKeyboardQueue(e)).toBe(false);
        expect(rw(e, BDA.KBD_HEAD)).toBe(0x1F);
        expect(rw(e, BDA.KBD_TAIL)).toBe(tail);
        ww(e, BDA.KBD_HEAD, 0x1E);
        ww(e, BDA.KBD_TAIL, 0x40);
        expect(readKeyboardQueue(e)).toBeNull();
    });
});
