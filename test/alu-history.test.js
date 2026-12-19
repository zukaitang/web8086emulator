import { describe, expect, it } from 'vitest';
import { executeBinaryStep } from '../src/CPU8086.js';
import { resetMachine } from '../src/Machine.js';
import { CODE_ADDR, makeEngine } from './helpers.js';

const execute = (bytes, setup = () => {}) => {
    const e = makeEngine();
    e.mem.set(bytes, CODE_ADDR);
    setup(e);
    executeBinaryStep(e, {});
    return e;
};

describe('ALU history', () => {
    it('records byte and word operations with the actual operands and carry', () => {
        const byte = execute([0x04, 0x01], e => { e.reg.AX = 0x12FF; });
        expect(byte.lastAlu).toEqual({ operation: 'ADD', lhs: 0xFF, rhs: 1, bits: 8, result: 0, carry: null });
        expect(byte.reg.AX).toBe(0x1200);

        const word = execute([0x15, 0x01, 0x00], e => { e.reg.AX = 0xFFFF; e.flags.CF = 1; });
        expect(word.lastAlu).toEqual({ operation: 'ADC', lhs: 0xFFFF, rhs: 1, bits: 16, result: 1, carry: 1 });
        expect(word.reg.AX).toBe(1);
        const borrow = execute([0x1C, 0x02], e => { e.reg.AX = 1; e.flags.CF = 1; });
        expect(borrow.lastAlu).toEqual({ operation: 'SBB', lhs: 1, rhs: 2, bits: 8, result: 0xFE, carry: 1 });
    });

    it('records comparisons, tests and unary operations without changing their write behavior', () => {
        const cmp = execute([0x3D, 0x02, 0x00], e => { e.reg.AX = 5; });
        expect(cmp.lastAlu).toMatchObject({ operation: 'CMP', lhs: 5, rhs: 2, result: 3 });
        expect(cmp.reg.AX).toBe(5);
        const test = execute([0xA8, 0x0F], e => { e.reg.AX = 0xA5; });
        expect(test.lastAlu).toMatchObject({ operation: 'TEST', lhs: 0xA5, rhs: 0x0F, result: 5 });
        expect(test.reg.AX).toBe(0xA5);
        expect(execute([0x40], e => { e.reg.AX = 0xFFFF; }).lastAlu)
            .toMatchObject({ operation: 'INC', lhs: 0xFFFF, rhs: 1, result: 0 });
        expect(execute([0xF6, 0xD8], e => { e.reg.AX = 1; }).lastAlu)
            .toMatchObject({ operation: 'NEG', lhs: 1, rhs: null, result: 0xFF });
        expect(execute([0xF6, 0xD0], e => { e.reg.AX = 0x55; }).lastAlu)
            .toMatchObject({ operation: 'NOT', lhs: 0x55, rhs: null, result: 0xAA });
    });

    it('records shift counts and input carry for rotates through carry', () => {
        const e = execute([0xD0, 0xD0], e => { e.reg.AX = 0x80; e.flags.CF = 1; });
        expect(e.lastAlu).toEqual({ operation: 'RCL', lhs: 0x80, rhs: 1, bits: 8, result: 1, carry: 1 });
        const shift = execute([0xD1, 0xE0], e => { e.reg.AX = 0x8001; });
        expect(shift.lastAlu).toMatchObject({ operation: 'SHL', lhs: 0x8001, rhs: 1, result: 2, bits: 16 });
    });

    it('retains history across non-ALU instructions and clears it on reset', () => {
        const e = execute([0x04, 0x01, 0xB8, 0x34, 0x12]);
        const history = { ...e.lastAlu };
        executeBinaryStep(e, {});
        expect(e.lastAlu).toEqual(history);
        expect(e.reg.AX).toBe(0x1234);
        resetMachine(e);
        expect(e.lastAlu).toBeNull();
    });
});
