import { describe, expect, it } from 'vitest';
import { Assembler8086 } from '../src/Assembler8086.js';
import { assembleAndRun, asmHex, loadProgram, runToStop } from './helpers.js';

describe('MASM syntax', () => {
    it('supports typed data symbols, OFFSET and PTR', () => {
        const asm = new Assembler8086();
        const bin = asm.assemble(`ORG 100h
start:
    mov ax, value
    mov bx, OFFSET value
    mov BYTE PTR flag, 7
    hlt
value DW 1234h
flag DB 0
END start`);
        expect([...bin.slice(0, 3)]).toEqual([0xA1, 0x0C, 0x01]);
        expect(asm.entry).toBe(0x100);
        const e = assembleAndRun(`ORG 100h
start:
    mov ax, value
    mov bx, OFFSET value
    mov BYTE PTR flag, 7
    hlt
value DW 1234h
flag DB 0
END start`);
        expect(e.reg.AX).toBe(0x1234);
        expect(e.reg.BX).toBe(0x10C);
        expect(e.mem[0x10E]).toBe(7);
    });

    it('expands nested DUP and uninitialized (?) data', () => {
        expect(asmHex('items DB 2 DUP (1, 2 DUP (0))\nwords DW 3 DUP (?)'))
            .toBe('01 00 00 01 00 00 00 00 00 00 00 00');
    });

    it('flattens named segments in source order and validates ASSUME', () => {
        const asm = new Assembler8086();
        const bin = asm.assemble(`DATASEG SEGMENT PARA PUBLIC 'DATA'
value DW 1234h
DATASEG ENDS
CODESEG SEGMENT PARA PUBLIC 'CODE'
ASSUME CS:CODESEG, DS:DATASEG, ES:NOTHING, SS:CODESEG
start PROC NEAR
    mov ax, value
    hlt
start ENDP
CODESEG ENDS
END start`);
        expect([...bin.slice(0, 2)]).toEqual([0x34, 0x12]);
        expect(asm.entry).toBe(16);
    });

    it('keeps data-before-code addresses aligned with the flat image, with or without ORG', () => {
        const { e: withoutOrg } = loadProgram(`DATA SEGMENT
value DB 41h
DATA ENDS
CODE SEGMENT
start:
    mov ax, DATA
    mov ds, ax
    mov al, value
    hlt
CODE ENDS
END start`, { origin: 100 });
        expect(runToStop(withoutOrg)).toBe(true);
        expect(withoutOrg.reg.AX & 0xFF).toBe(0x41);

        const withOrg = assembleAndRun(`DATA SEGMENT
value DB 41h
DATA ENDS
CODE SEGMENT
ORG 100h
start:
    mov ax, DATA
    mov ds, ax
    mov al, value
    hlt
CODE ENDS
END start`);
        expect(withOrg.reg.AX & 0xFF).toBe(0x41);
    });

    it('rejects ORG moving backward over bytes already emitted', () => {
        expect(() => new Assembler8086().assemble('value DB 1\nORG 0'))
            .toThrow(/ORG .*moves backward/i);
    });

    it('reports malformed segment and ASSUME declarations', () => {
        expect(() => asmHex('CODE SEGMENT\nNOP\nDATA ENDS')).toThrow(/does not match/);
        expect(() => asmHex('CODE SEGMENT\nASSUME DS:MISSING\nCODE ENDS')).toThrow(/unknown segment/i);
        expect(() => asmHex('ASSUME AX:CODE')).toThrow(/invalid ASSUME/i);
    });

    it('rejects NASM-only source forms', () => {
        for (const source of ['TIMES 2 NOP', 'RESB 8', '[BITS 16]', '%define N 1', 'mov ax, $$', 'mov ax, 0x10', 'mov ax, 1 << 2', 'mov ax, 1 % 2', 'mov WORD [BX], 1', '.loop: NOP']) {
            expect(() => asmHex(source), source).toThrow(/NASM|not supported|requires PTR|Invalid number|Unexpected character/i);
        }
    });

    it('supports MASM word operators and decimal/binary/octal numbers', () => {
        expect(asmHex('mov ax, 0FFh AND NOT 0Fh')).toBe('B8 F0 00');
        expect(asmHex('mov ax, 101b OR 7')).toBe('B8 07 00');
        expect(asmHex('mov ax, 17o')).toBe('B8 0F 00');
    });
});
