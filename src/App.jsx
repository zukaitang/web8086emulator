import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Assembler8086 } from './Assembler8086.js';
import { IOBus } from './devices/IOBus.js';
import { NullDevice } from './devices/NullDevice.js';
import { SpeakerDevice } from './devices/SpeakerDevice.js';
import { DiskDevice } from './devices/DiskDevice.js';
import { KeyboardDevice } from './devices/KeyboardDevice.js';
import { PIC8259Device } from './devices/PIC8259Device.js';
import {
    ADDR_SPACE,
    VGA_BASE, VGA_COLS, VGA_ROWS,
    toHex, calcPhys,
    readMem8, writeMem8Safe,
    packFlags,
    createEngine,
    executeStep,
} from './CPU8086.js';
import { resetMachine, startProgram, bootFromDisk as loadBootSector, hasBootSignature, BOOT_LOAD_ADDR } from './Machine.js';
import { BDA, getCursor, setCursor, refreshTicks, wb } from './bios/bda.js';
import { installRom } from './bios/rom.js';
import { enqueueKey, readKeyboardQueue, clearKeyboardQueue } from './bios/int16.js';

// ==========================================
// 1. CONSTANTS & UTILITIES
// ==========================================
const DOS_COLORS = [
    "#000000", "#0000AA", "#00AA00", "#00AAAA", "#AA0000", "#AA00AA", "#AA5500", "#AAAAAA",
    "#555555", "#5555FF", "#55FF55", "#55FFFF", "#FF5555", "#FF55FF", "#FFFF55", "#FFFFFF"
];

// Emulated CPU speed (instructions per second). A 4.77 MHz 8088 retires roughly 0.3-0.4 million
// instructions per second; "max" runs flat out within the frame time budget.
const SPEEDS = [
    { id: '477', label: '4.77 MHz', ips: 400_000 },
    { id: '10', label: '10 MHz', ips: 900_000 },
    { id: 'max', label: 'Max', ips: Infinity },
];
const FRAME_TIME_BUDGET_MS = 12;    // never block the UI thread for longer than this per animation frame
const MAX_FRAME_DELTA_MS = 50;      // clamp after tab switches so the CPU does not "catch up" in one burst

const DEFAULT_CODE = `ORG 100h
ASSUME CS:CODE, DS:DATA

DATA SEGMENT WORD PUBLIC 'DATA'
hello8086 DW 0C48h, 0E65h, 0A6Ch, 0B6Ch, 096Fh, 0020h, 0D38h, 0C30h, 0E38h, 0A36h
DATA ENDS

CODE SEGMENT PARA PUBLIC 'CODE'
start:
    mov ax, DATA
    mov ds, ax          ; DS points to the data segment
    mov ax, 0B800h
	mov es, ax         ; ES points to Video RAM
	mov si, OFFSET hello8086  ; SI points to source data
	mov di, 1990       ; DI points to center of screen (Row 12, Column 35)
	mov cx, 10         ; Loop 10 times (10 characters)

print_loop:
	lodsw              ; Load word from [SI] into AX, SI += 2
	mov [es:di], ax    ; Write directly to VGA screen
	add di, 2          ; Move to next screen cell
	loop print_loop
	hlt

CODE ENDS
END start
`;

// ==========================================
// 2. UI SUB-COMPONENTS
// ==========================================

function HeaderControls({ isRunning, assemble, handleReset, toggleRun, stepUI, speedId, setSpeedId }) {
    return (
        <div className="flex flex-col md:flex-row justify-between items-center bg-slate-900 px-3 py-2 rounded-xl border border-slate-800 shadow-lg">
            <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-gradient-to-br from-blue-600 to-indigo-800 rounded-lg flex items-center justify-center shadow-lg shadow-indigo-500/20">
                    <span className="font-bold text-white text-lg">WS</span>
                </div>
                <div>
                    <h1 className="project-title text-lg font-bold text-white tracking-tight">WEB 8086 EMULATOR</h1>
                    <p className="text-[10px] text-slate-400 uppercase tracking-widest">
                        1MB RAM MAP | Engine: <span className="ml-1 text-fuchsia-400 font-bold">X86 HARDWARE</span>
                    </p>
                </div>
            </div>
            <div className="flex flex-wrap gap-2 mt-2 md:mt-0 justify-center items-center">
                <button onClick={assemble} disabled={isRunning} className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-sm font-bold shadow-lg transition-all active:scale-95 disabled:opacity-50">Assemble</button>
                <button onClick={handleReset} className="px-4 py-2 bg-slate-600 hover:bg-slate-500 text-white rounded-lg text-sm font-bold shadow-lg transition-all active:scale-95">🔄 Reset</button>
                <label className="flex items-center gap-2 px-3 py-2 bg-slate-800 border border-slate-700 rounded-lg text-xs text-slate-300" title="Emulated CPU speed">
                    <span>Speed</span>
                    <select value={speedId} onChange={ev => setSpeedId(ev.target.value)} className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-amber-400 font-bold focus:outline-none">
                        {SPEEDS.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}
                    </select>
                </label>
                <button onClick={toggleRun} className={`px-4 py-2 text-white rounded-lg text-sm font-bold shadow-lg ${isRunning ? "bg-red-600" : "bg-emerald-600"}`}>
                    {isRunning ? "Stop" : "Run"}
                </button>
                <button onClick={stepUI} disabled={isRunning} className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-lg text-sm font-bold shadow-lg disabled:opacity-50">Step</button>
            </div>
        </div>
    );
}

function ToolSidebar({ isRunning, initAudio, bootFromDisk, loadStateFromJson, saveStateToJson, eng, hasBootSig, speakerRef, collapsed, setCollapsed, theme, setTheme, orgOffset, setOrgOffset, cpuModel, setCpuModel }) {
    const actionClass = `w-full flex items-center gap-3 rounded-lg px-3 py-3 text-sm font-bold transition-colors ${collapsed ? 'justify-center' : ''}`;
    return (
        <aside className={`flex h-full min-h-0 flex-col overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 p-2 shadow-xl transition-[width] ${collapsed ? 'w-16' : 'w-48'}`}>
            <button onClick={() => setCollapsed(v => !v)} className="mb-3 flex h-10 shrink-0 items-center justify-center rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700" title={collapsed ? 'Expand toolbar' : 'Collapse toolbar'} aria-label={collapsed ? 'Expand toolbar' : 'Collapse toolbar'}>
                {collapsed ? '☰' : '☰　Collapse'}
            </button>
            <div className="shrink-0 space-y-2">
                <label title="Load state from JSON" className={`${actionClass} cursor-pointer bg-fuchsia-600 text-white hover:bg-fuchsia-500`}><span>📥</span>{!collapsed && <span>Load JSON</span>}<input type="file" accept=".json" className="hidden" onChange={loadStateFromJson} disabled={isRunning} /></label>
                <button onClick={saveStateToJson} disabled={isRunning} title="Save to JSON" className={`${actionClass} bg-fuchsia-700 text-white hover:bg-fuchsia-600 disabled:opacity-50`}><span>💾</span>{!collapsed && <span>Save JSON</span>}</button>
                <button onClick={initAudio} title="Audio" className={`${actionClass} bg-slate-700 text-white hover:bg-slate-600`}><span>🔊</span>{!collapsed && <span>Audio</span>}</button>
                <button onClick={bootFromDisk} disabled={isRunning} title="Boot from disk" className={`${actionClass} bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-50`}><span>🚀</span>{!collapsed && <span>Boot</span>}</button>
            </div>
            <div className="mt-auto shrink-0 space-y-3">
                {!collapsed && <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div className="mb-2 text-[9px] font-bold uppercase text-slate-500">Assembler</div>
                    <div className="space-y-1 text-[10px]">
                        <label className="flex items-center justify-between gap-2">
                            <span>ORG</span>
                            <input type="text" value={orgOffset} onChange={ev => setOrgOffset(ev.target.value)} className="w-20 bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-amber-400 text-center font-bold focus:outline-none focus:border-amber-500" />
                        </label>
                        <label className="flex items-center justify-between gap-2" title="Instruction set fallback when the source has no CPU directive">
                            <span>CPU</span>
                            <select value={cpuModel} onChange={ev => setCpuModel(ev.target.value)} className="w-20 bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-amber-400 font-bold focus:outline-none focus:border-amber-500">
                                <option value="8086">8086</option>
                                <option value="186">80186</option>
                            </select>
                        </label>
                    </div>
                </div>}
                {!collapsed && <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div className="mb-2 text-[9px] font-bold uppercase text-slate-500">BIOS Status</div>
                    <div className="space-y-1 text-[10px]"><div className="flex justify-between gap-2"><span>CPU:</span><span className={eng.current.halted ? 'text-amber-400' : 'text-slate-300'}>{eng.current.cpuModel === '186' ? '80186' : '8086'}{eng.current.halted ? ' · idle' : ''}</span></div><div className="flex justify-between gap-2"><span>Boot Sig:</span><span className={hasBootSig ? 'text-emerald-500' : 'text-red-500'}>{hasBootSig ? '0xAA55' : 'MISSING'}</span></div><div className="flex justify-between gap-2"><span>Audio:</span><span className={speakerRef.current?.beeping ? 'text-amber-400' : 'text-slate-600'}>{speakerRef.current?.beeping ? 'ON' : 'OFF'}</span></div></div>
                </div>}
                <button onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} className={actionClass + ' bg-slate-800 text-slate-200 hover:bg-slate-700'}>
                    <span>{theme === 'dark' ? '☀️' : '🌙'}</span>{!collapsed && <span>{theme === 'dark' ? 'Light theme' : 'Dark theme'}</span>}
                </button>
                {!collapsed && <a href="https://github.com/daohainam/web8086emulator" target="_blank" rel="noopener noreferrer" title="Star this project on GitHub" className="block rounded-lg border border-amber-400/40 bg-amber-500/10 px-3 py-2 text-center text-xs font-bold text-amber-200 hover:bg-amber-500/20">☆ Star on GitHub</a>}
            </div>
        </aside>
    );
}

function CodeEditor({ code, setCode }) {
    const [maximized, setMaximized] = React.useState(false);
    const inner = (
        <div className={maximized ? "fixed inset-0 z-50 flex flex-col bg-slate-900" : "bg-slate-900 rounded-xl border border-slate-800 overflow-hidden shadow-xl flex flex-col h-full min-h-0"}>
            <div className="bg-slate-950/50 px-4 py-2 border-b border-slate-800 flex justify-between items-center z-20 relative">
                <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">SOURCE CODE</h2>
                <div className="flex items-center space-x-4 text-[10px]">
                    <label className="px-2 py-1 bg-slate-700 hover:bg-slate-600 text-slate-200 rounded cursor-pointer transition-all active:scale-95">
                        📂 Load .asm
                        <input type="file" accept=".asm,.s,.txt" className="hidden" onChange={e => {
                            const file = e.target.files[0];
                            if (!file) return;
                            const reader = new FileReader();
                            reader.onload = ev => setCode(ev.target.result);
                            reader.readAsText(file);
                            e.target.value = null;
                        }} />
                    </label>
                    <button onClick={() => setMaximized(m => !m)} className="px-2 py-1 bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition-all active:scale-95" title={maximized ? 'Restore' : 'Maximize'}>
                        {maximized ? '⛶' : '⛶'}{maximized ? ' ↙' : ' ↗'}
                    </button>
                </div>
            </div>
            <div className="relative flex-1 bg-slate-950/30 overflow-hidden">
                <textarea
                    value={code}
                    onChange={(ev) => { setCode(ev.target.value); }}
                    className="absolute inset-0 w-full h-full bg-transparent p-4 font-mono text-[13px] focus:outline-none resize-none leading-[24px] whitespace-pre custom-scrollbar z-10 text-emerald-400"
                    spellCheck="false"
                />
            </div>
        </div>
    );
    return inner;
}

function VGAMonitor({ memory, cs, ip, cursorX, cursorY }) {
    const [focused, setFocused] = React.useState(false);
    if (!memory) return null;
    // The BIOS keeps the active text page in the BDA (0040:0062); each page is 4 KB.
    const pageBaseAddr = VGA_BASE + (memory[BDA.ACTIVE_PAGE] & 7) * 0x1000;

    return (
        <div
            className={`bg-slate-800 p-2 rounded-xl border-4 shadow-2xl flex flex-col items-center overflow-x-auto outline-none transition-colors ${focused ? 'border-green-500' : 'border-slate-700'}`}
            tabIndex={0}
            data-kbd-capture="true"
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            title="VGA Screen — click here and type to send keyboard input"
        >
            <div className="w-full flex justify-between mb-2 px-2 text-[10px] text-slate-400 font-bold min-w-max">
                <span>VGA {VGA_COLS}x{VGA_ROWS} TEXT MODE{focused ? <span className="ml-2 text-green-400">⌨ KEYBOARD ACTIVE</span> : ''}</span>
                <div className="flex space-x-2">
                     <span className="text-blue-400">CS: {toHex(cs)}</span>
                     <span className="text-amber-400">IP: {toHex(ip)}</span>
                </div>
            </div>
            <div className="bg-black p-2 rounded border border-slate-900 font-mono text-[11px] leading-none whitespace-pre select-none ring-2 ring-black">
                {Array.from({ length: VGA_ROWS }).map((_, y) => (
                    <div key={y} className="flex h-[1.1em]">
                        {Array.from({ length: VGA_COLS }).map((_, x) => {
                            const offset = (y * VGA_COLS + x) * 2;
                            const charCode = memory[pageBaseAddr + offset] || 0;
                            const attr = memory[pageBaseAddr + offset + 1];
                            const fg = DOS_COLORS[attr & 0x0F];
                            const bg = DOS_COLORS[(attr >> 4) & 0x0F];
                            const displayChar = (charCode >= 32 && charCode <= 126) ? String.fromCharCode(charCode) : ' ';
                            const isCursor = (x === cursorX && y === cursorY);
                            
                            return (
                                <span key={x} style={{ color: fg, backgroundColor: bg, width: '1ch', textAlign: 'center', display: 'inline-block', position: 'relative' }}>
                                    {displayChar}
                                    {isCursor && <span className="absolute left-0 bottom-[1px] w-full h-[2px] bg-slate-300 animate-cursor-blink z-10"></span>}
                                </span>
                            );
                        })}
                    </div>
                ))}
            </div>
        </div>
    );
}

function KeyboardPanel({ eng, forceRender }) {
    const inputRef = React.useRef(null);
    const buffer = readKeyboardQueue(eng.current);

    const handleClear = () => {
        clearKeyboardQueue(eng.current);
        forceRender();
    };

    // Keys typed into this input reach the emulator through the root key handler (the input is a
    // keyboard-capture region); here we only keep the native field empty.
    const onInputKeyDown = (e) => {
        if (e.key === 'Tab') e.preventDefault();
        requestAnimationFrame(() => { if (inputRef.current) inputRef.current.value = ''; });
    };

    return (
        <div className="flex min-h-[150px] flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-900 shadow-xl">
            <div className="bg-slate-950/50 px-2 py-2 border-b border-slate-800 flex shrink-0 justify-between items-center gap-1 whitespace-nowrap">
                <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">Keyboard Buffer</h2>
                <div className="flex items-center gap-1">
                    <span className="text-[10px] text-slate-500 font-mono" title="16 slots, 15 usable">{buffer ? buffer.length + '/15' : '—'}</span>
                    <button
                        onClick={handleClear}
                        disabled={!buffer?.length}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-red-700 text-slate-200 rounded transition-colors font-bold disabled:opacity-50"
                    >Clear</button>
                </div>
            </div>

            {/* Text input — type here to send keys to the emulator */}
            <div className="px-2 py-2 border-b border-slate-800 flex shrink-0 items-center gap-2">
                <span className="text-[10px] text-slate-500 font-mono whitespace-nowrap">Type here:</span>
                <input
                    ref={inputRef}
                    type="text"
                    className="min-w-0 flex-1 bg-slate-800 border border-slate-700 rounded px-2 py-1 text-[12px] text-emerald-300 font-mono focus:outline-none focus:border-cyan-500 placeholder-slate-600"
                    placeholder="click and type…"
                    data-kbd-capture="true"
                    onKeyDown={onInputKeyDown}
                    onChange={() => {}}  /* controlled — value reset via rAF */
                    autoComplete="off" autoCorrect="off" spellCheck={false}
                />
            </div>

            {/* Buffer contents table */}
            <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto font-mono text-[10px]">
                {buffer === null ? (
                    <div className="px-4 py-3 text-slate-600 italic">Queue unavailable</div>
                ) : buffer.length === 0 ? (
                    <div className="px-4 py-3 text-slate-600 italic">(empty)</div>
                ) : (
                    <table className="w-full">
                        <thead className="sticky top-0 bg-slate-900">
                            <tr className="text-slate-500 border-b border-slate-800">
                                <th className="px-1 py-1 text-left font-bold">#</th>
                                <th className="px-1 py-1 text-left font-bold">ASCII</th>
                                <th className="px-1 py-1 text-left font-bold">Scan</th>
                                <th className="px-1 py-1 text-left font-bold">Char</th>
                            </tr>
                        </thead>
                        <tbody>
                            {buffer.map((entry, i) => (
                                <tr key={i} className="border-b border-slate-800/50 hover:bg-slate-800/40">
                                    <td className="px-1 py-0.5 text-slate-500">{i}</td>
                                    <td className="px-1 py-0.5 text-amber-400">0x{entry.char.toString(16).padStart(2,'0').toUpperCase()}</td>
                                    <td className="px-1 py-0.5 text-blue-400">0x{entry.scan.toString(16).padStart(2,'0').toUpperCase()}</td>
                                    <td className="px-1 py-0.5 text-emerald-400">
                                        {entry.char >= 32 && entry.char <= 126 ? `'${String.fromCharCode(entry.char)}'` : '·'}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}

function IOPortPanel({ bus, addLog }) {
    const [portStr, setPortStr] = React.useState('60');
    const [valStr, setValStr]   = React.useState('00');
    const [lastIn, setLastIn]   = React.useState(null); // { port, val } from last IN read

    const parseHex = (s, fallback = 0) => { const n = parseInt(s, 16); return isNaN(n) ? fallback : n; };

    const handleOut = () => {
        if (!bus) return;
        const port = parseHex(portStr) & 0xFFFF;
        const val  = parseHex(valStr)  & 0xFF;
        bus.write(port, val);
        addLog(`[Manual] OUT 0x${port.toString(16).toUpperCase().padStart(4,'0')}, 0x${val.toString(16).toUpperCase().padStart(2,'0')}`);
    };

    const handleIn = () => {
        if (!bus) return;
        const port = parseHex(portStr) & 0xFFFF;
        const val  = bus.read(port) & 0xFF;
        setLastIn({ port, val });
        addLog(`[Manual]  IN 0x${port.toString(16).toUpperCase().padStart(4,'0')} → 0x${val.toString(16).toUpperCase().padStart(2,'0')}`);
    };

    const fieldCls = 'w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-[12px] font-mono focus:outline-none focus:border-cyan-500';

    return (
        <div className="bg-slate-900 rounded-xl border border-slate-800 overflow-hidden shadow-xl">
            <div className="bg-slate-950/50 px-4 py-2 border-b border-slate-800">
                <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">I/O Port Access</h2>
            </div>
            <div className="px-4 py-3 space-y-3">
                <div className="flex gap-2 items-end">
                    <div className="flex-1">
                        <label className="block text-[9px] text-slate-500 font-mono mb-1">PORT (hex)</label>
                        <input
                            type="text" maxLength={4}
                            value={portStr}
                            onChange={e => setPortStr(e.target.value.replace(/[^0-9a-fA-F]/g,''))}
                            className={`${fieldCls} text-amber-400`}
                        />
                    </div>
                    <div className="flex-1">
                        <label className="block text-[9px] text-slate-500 font-mono mb-1">VALUE (hex)</label>
                        <input
                            type="text" maxLength={2}
                            value={valStr}
                            onChange={e => setValStr(e.target.value.replace(/[^0-9a-fA-F]/g,''))}
                            className={`${fieldCls} text-emerald-400`}
                        />
                    </div>
                </div>
                <div className="flex gap-2">
                    <button
                        onClick={handleOut}
                        className="flex-1 px-3 py-1.5 bg-fuchsia-700 hover:bg-fuchsia-600 text-white rounded text-[11px] font-bold transition-colors active:scale-95 font-mono"
                    >OUT →</button>
                    <button
                        onClick={handleIn}
                        className="flex-1 px-3 py-1.5 bg-cyan-800 hover:bg-cyan-700 text-white rounded text-[11px] font-bold transition-colors active:scale-95 font-mono"
                    >← IN</button>
                </div>
                {lastIn !== null && (
                    <div className="text-[10px] font-mono text-center text-cyan-300 bg-slate-800 rounded px-2 py-1">
                        IN 0x{lastIn.port.toString(16).toUpperCase().padStart(4,'0')} →{' '}
                        <span className="text-emerald-400 font-bold">
                            0x{lastIn.val.toString(16).toUpperCase().padStart(2,'0')}
                        </span>
                        {' '}({lastIn.val})
                    </div>
                )}
            </div>
        </div>
    );
}

function DiskViewer({ diskMemory }) {
    const BLOCKS_PER_PAGE = 64;
    const BLOCK_SIZE = 16;
    const TOTAL_BLOCKS = Math.floor(diskMemory.length / BLOCK_SIZE);
    const TOTAL_PAGES = Math.ceil(TOTAL_BLOCKS / BLOCKS_PER_PAGE);

    const [page, setPage] = React.useState(0);
    const [maximized, setMaximized] = React.useState(false);
    const pageStart = page * BLOCKS_PER_PAGE;

    return (
        <div className={maximized ? "fixed inset-0 z-50 flex flex-col bg-slate-900" : "bg-slate-900 rounded-xl border border-slate-800 flex flex-col overflow-hidden shadow-xl h-40"}>
            <div className="bg-slate-950/50 px-4 py-2 border-b border-slate-800 flex justify-between items-center gap-2">
                <h2 className="text-[10px] font-bold text-amber-500 uppercase tracking-widest font-mono whitespace-nowrap">Virtual Disk</h2>
                <div className="flex items-center gap-2 ml-auto">
                    <button
                        onClick={() => setPage(p => Math.max(0, p - 1))}
                        disabled={page === 0}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded disabled:opacity-30 transition-colors font-bold"
                    >◀</button>
                    <select
                        value={page}
                        onChange={e => setPage(Number(e.target.value))}
                        className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-amber-400 text-[10px] font-mono focus:outline-none focus:border-amber-500"
                    >
                        {Array.from({ length: TOTAL_PAGES }).map((_, p) => {
                            const blkStart = p * BLOCKS_PER_PAGE;
                            const byteStart = blkStart * BLOCK_SIZE;
                            return (
                                <option key={p} value={p}>
                                    {`Pg ${p}  0x${byteStart.toString(16).toUpperCase().padStart(5, '0')}–0x${(byteStart + BLOCKS_PER_PAGE * BLOCK_SIZE - 1).toString(16).toUpperCase().padStart(5, '0')}`}
                                </option>
                            );
                        })}
                    </select>
                    <button
                        onClick={() => setPage(p => Math.min(TOTAL_PAGES - 1, p + 1))}
                        disabled={page === TOTAL_PAGES - 1}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded disabled:opacity-30 transition-colors font-bold"
                    >▶</button>
                    <button
                        onClick={() => setMaximized(m => !m)}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition-colors font-bold"
                        title={maximized ? 'Restore' : 'Maximize'}
                    >{maximized ? '↙ Restore' : '↗ Max'}</button>
                </div>
            </div>
            <div className={`p-3 overflow-auto flex-1 font-mono text-[9px] bg-slate-950/50 custom-scrollbar gap-2 ${maximized ? 'grid grid-cols-8' : 'grid grid-cols-4'}`}>
                {Array.from({ length: BLOCKS_PER_PAGE }).map((_, i) => {
                    const absBlock = pageStart + i;
                    const diskOff = absBlock * BLOCK_SIZE;
                    return (
                        <div key={i} className="flex flex-col border border-slate-800 p-1 rounded">
                            <span className="text-slate-600 mb-1">BLK {absBlock.toString(16).toUpperCase().padStart(4, '0')}</span>
                            <div className="flex flex-wrap gap-1">
                                {Array.from({ length: BLOCK_SIZE }).map((_, b) => (
                                    <span key={b} className={diskMemory[diskOff + b] !== 0 ? "text-amber-400" : "text-slate-900"}>
                                        {(diskMemory[diskOff + b] || 0).toString(16).toUpperCase().padStart(2, '0')}
                                    </span>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

function FloppyDiskViewer({ floppyMemory, onLoadFloppy }) {
    const BLOCKS_PER_PAGE = 64;
    const BLOCK_SIZE = 16;
    const TOTAL_BLOCKS = Math.floor(floppyMemory.length / BLOCK_SIZE);
    const TOTAL_PAGES = Math.ceil(TOTAL_BLOCKS / BLOCKS_PER_PAGE);

    const [page, setPage] = React.useState(0);
    const [maximized, setMaximized] = React.useState(false);
    const fileInputRef = React.useRef(null);
    const pageStart = page * BLOCKS_PER_PAGE;

    const handleFileLoad = (ev) => {
        const file = ev.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (e) => {
            onLoadFloppy && onLoadFloppy(new Uint8Array(e.target.result));
        };
        reader.readAsArrayBuffer(file);
        ev.target.value = '';
    };

    return (
        <div className={maximized ? "fixed inset-0 z-50 flex flex-col bg-slate-900" : "bg-slate-900 rounded-xl border border-slate-800 flex flex-col overflow-hidden shadow-xl h-40"}>
            <div className="bg-slate-950/50 px-4 py-2 border-b border-slate-800 flex justify-between items-center gap-2">
                <h2 className="text-[10px] font-bold text-cyan-500 uppercase tracking-widest font-mono whitespace-nowrap">Floppy Disk A:</h2>
                <div className="flex items-center gap-2 ml-auto">
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".img,.flp,.bin"
                        className="hidden"
                        onChange={handleFileLoad}
                    />
                    <button
                        onClick={() => fileInputRef.current && fileInputRef.current.click()}
                        className="px-2 py-0.5 text-[10px] bg-cyan-800 hover:bg-cyan-700 text-slate-200 rounded transition-colors font-bold"
                        title="Load floppy image (.img/.flp/.bin)"
                    >📂 Load</button>
                    <button
                        onClick={() => setPage(p => Math.max(0, p - 1))}
                        disabled={page === 0}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded disabled:opacity-30 transition-colors font-bold"
                    >◀</button>
                    <select
                        value={page}
                        onChange={e => setPage(Number(e.target.value))}
                        className="bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-cyan-400 text-[10px] font-mono focus:outline-none focus:border-cyan-500"
                    >
                        {Array.from({ length: TOTAL_PAGES }).map((_, p) => {
                            const blkStart = p * BLOCKS_PER_PAGE;
                            const byteStart = blkStart * BLOCK_SIZE;
                            return (
                                <option key={p} value={p}>
                                    {`Pg ${p}  0x${byteStart.toString(16).toUpperCase().padStart(6, '0')}–0x${(byteStart + BLOCKS_PER_PAGE * BLOCK_SIZE - 1).toString(16).toUpperCase().padStart(6, '0')}`}
                                </option>
                            );
                        })}
                    </select>
                    <button
                        onClick={() => setPage(p => Math.min(TOTAL_PAGES - 1, p + 1))}
                        disabled={page === TOTAL_PAGES - 1}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded disabled:opacity-30 transition-colors font-bold"
                    >▶</button>
                    <button
                        onClick={() => setMaximized(m => !m)}
                        className="px-2 py-0.5 text-[10px] bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition-colors font-bold"
                        title={maximized ? 'Restore' : 'Maximize'}
                    >{maximized ? '↙ Restore' : '↗ Max'}</button>
                </div>
            </div>
            <div className={`p-3 overflow-auto flex-1 font-mono text-[9px] bg-slate-950/50 custom-scrollbar gap-2 ${maximized ? 'grid grid-cols-8' : 'grid grid-cols-4'}`}>
                {Array.from({ length: BLOCKS_PER_PAGE }).map((_, i) => {
                    const absBlock = pageStart + i;
                    const diskOff = absBlock * BLOCK_SIZE;
                    return (
                        <div key={i} className="flex flex-col border border-slate-800 p-1 rounded">
                            <span className="text-slate-600 mb-1">BLK {absBlock.toString(16).toUpperCase().padStart(4, '0')}</span>
                            <div className="flex flex-wrap gap-1">
                                {Array.from({ length: BLOCK_SIZE }).map((_, b) => (
                                    <span key={b} className={floppyMemory[diskOff + b] !== 0 ? "text-cyan-400" : "text-slate-900"}>
                                        {(floppyMemory[diskOff + b] || 0).toString(16).toUpperCase().padStart(2, '0')}
                                    </span>
                                ))}
                            </div>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

const MEMORY_ROW_MIN_HEIGHT = 16;
// Header (36px), panel borders (2px), and body padding (12px).
const MEMORY_PANEL_CHROME = 50;

function MemoryViewer({ title = "Memory View", getMemByte, memSegStr, setMemSegStr, memOffStr, setMemOffStr, hasToggle = false, isToggled = false, onToggle, onMemoryChange, isRunning, onLoadMemory, className, fixedRows, rowHeight }) {
    const [maximized, setMaximized] = React.useState(false);
    const [visibleRows, setVisibleRows] = React.useState(8);
    const contentRef = React.useRef(null);
    React.useEffect(() => {
        if (maximized || fixedRows || !contentRef.current) return undefined;
        const observer = new ResizeObserver(([entry]) => {
            setVisibleRows(Math.max(8, Math.floor((entry.contentRect.height + 0.1) / rowHeight)));
        });
        observer.observe(contentRef.current);
        return () => observer.disconnect();
    }, [maximized, fixedRows, rowHeight]);
    const seg = parseInt(memSegStr.replace(/0x/i, ''), 16) || 0;
    const off = parseInt(memOffStr.replace(/0x/i, ''), 16) || 0;

    const handleFileUpload = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            const buffer = ev.target.result;
            const u8 = new Uint8Array(buffer);
            let data = u8;
            if (file.name.match(/\.(hex|txt)$/i)) {
                const isText = u8.length > 0 && u8.slice(0, 1024).every(b => b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126));
                if (isText) {
                    const text = new TextDecoder().decode(u8);
                    const hexMatches = text.match(/[0-9A-Fa-f]{2}/g);
                    if (hexMatches && hexMatches.length > 0) {
                        data = new Uint8Array(hexMatches.map(h => parseInt(h, 16)));
                    }
                }
            }
            if (onLoadMemory) onLoadMemory(calcPhys(seg, off), data, file.name);
        };
        reader.readAsArrayBuffer(file);
        e.target.value = null; 
    };

    const rows = [];
    const rowCount = maximized ? 32 : (fixedRows || visibleRows);
    for (let r = 0; r < rowCount; r++) { 
        const rowOff = (off + r * 16) & 0xFFFF;
        const rowPhys = calcPhys(seg, rowOff);
        const bytes = [];
        const chars = [];
        for (let c = 0; c < 16; c++) {
            const addr = rowPhys + c;
            const val = getMemByte && getMemByte(addr); 
            
            if (val !== null && val !== undefined) {
                bytes.push(
                    <input
                        key={`${addr}-${val}`}
                        type="text"
                        maxLength={2}
                        defaultValue={val.toString(16).padStart(2, '0').toUpperCase()}
                        onBlur={(e) => onMemoryChange && onMemoryChange(addr, e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
                        onFocus={(e) => e.target.select()}
                        disabled={isRunning}
                        className="memory-byte m-0 border-none bg-transparent text-center text-amber-400 outline-none focus:bg-slate-700 focus:text-white rounded-sm cursor-text disabled:cursor-default"
                    />
                );
                chars.push((val >= 32 && val <= 126) ? String.fromCharCode(val) : '.');
            } else {
                bytes.push(<span key={c} className="memory-byte text-red-900/50 inline-block text-center select-none font-bold">--</span>);
                chars.push('.');
            }
        }
        
        rows.push(
            <div key={r} className="memory-row flex space-x-3 items-center whitespace-nowrap">
                <span className="text-blue-400 w-[14ch] shrink-0 select-none">{toHex(seg)}:{toHex(rowOff)}</span>
                <span className="flex-1 flex justify-between">{bytes}</span>
                <span className="text-emerald-500 w-[16ch] shrink-0 text-right whitespace-pre">{chars.join('')}</span>
            </div>
        );
    }

    return (
        <div className={maximized ? "fixed inset-0 z-50 flex flex-col bg-slate-900" : ("memory-viewer bg-slate-900 rounded-xl border border-slate-800 flex flex-col overflow-hidden shadow-xl " + (className || ""))}>
            <div className="h-9 shrink-0 bg-slate-950/50 px-4 border-b border-slate-800 flex justify-between items-center">
                <div className="flex items-center space-x-3">
                    <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">{title}</h2>
                    {hasToggle && (
                        <label className="flex items-center space-x-1 text-[9px] text-slate-400 cursor-pointer hover:text-slate-200">
                            <input type="checkbox" checked={isToggled} onChange={e => onToggle(e.target.checked)} className="cursor-pointer" />
                            <span>View 2</span>
                        </label>
                    )}
                </div>
                <div className="flex space-x-3 text-[10px] items-center">
                    <div className="flex items-center space-x-1">
                        <span className="text-slate-500">SEG:</span>
                        <input type="text" value={memSegStr} onChange={e => setMemSegStr(e.target.value)} className="w-12 bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-blue-400 text-center font-bold focus:outline-none focus:border-blue-500" />
                    </div>
                    <div className="flex items-center space-x-1">
                        <span className="text-slate-500">OFF:</span>
                        <input type="text" value={memOffStr} onChange={e => setMemOffStr(e.target.value)} className="w-12 bg-slate-950 border border-slate-700 rounded px-1 py-0.5 text-amber-400 text-center font-bold focus:outline-none focus:border-amber-500" />
                    </div>
                    <label className={`flex items-center justify-center bg-indigo-600 hover:bg-indigo-500 text-white rounded px-2 py-0.5 cursor-pointer transition-colors ml-1 shadow-lg ${isRunning ? 'opacity-50 pointer-events-none' : ''}`}>
                        <span className="mr-1 text-[11px]">📥</span> Bin Load
                        <input type="file" className="hidden" accept=".bin,.hex,.com,.exe,.txt" onChange={handleFileUpload} disabled={isRunning} />
                    </label>
                    <button onClick={() => setMaximized(m => !m)} className="px-2 py-0.5 bg-slate-700 hover:bg-slate-600 text-slate-200 rounded transition-all active:scale-95 ml-1 text-[11px]" title={maximized ? 'Restore' : 'Maximize'}>
                        {maximized ? '↙ Restore' : '↗ Max'}
                    </button>
                </div>
            </div>
            <div ref={contentRef} className="memory-viewer-body font-mono text-[11px] bg-slate-950/50 flex flex-col overflow-auto custom-scrollbar flex-1">
                {rows}
            </div>
        </div>
    );
}

function RegisterCard({ name, value, changed, isRunning, onChange }) {
    return (
        <label className={'register-card' + (changed ? ' register-card--changed' : '')}>
            <span className="register-card-label">{name}</span>
            <input
                key={name + '-' + value}
                aria-label={name + ' register'}
                type="text"
                maxLength={6}
                defaultValue={toHex(value).slice(2)}
                disabled={isRunning}
                onFocus={ev => ev.target.select()}
                onBlur={ev => onChange(name, ev.target.value)}
                onKeyDown={ev => { if (ev.key === 'Enter') ev.target.blur(); }}
                className="register-value"
            />
        </label>
    );
}

function AluReadout({ entry }) {
    if (!entry) return <div className="register-readout"><span className="register-caption">ALU</span><span className="register-empty">No operation yet</span></div>;
    const hex = value => (value >>> 0).toString(16).toUpperCase().padStart(entry.bits / 4, '0');
    const symbols = { ADD: '+', ADC: '+', SUB: '−', SBB: '−', CMP: '−', CMPS: '−', SCAS: '−', AND: '&', TEST: '&', OR: '|', XOR: '^', INC: '+', DEC: '−' };
    const shifts = ['ROL', 'ROR', 'RCL', 'RCR', 'SHL', 'SHR', 'SAR'];
    let expression;
    if (symbols[entry.operation]) {
        const carry = entry.carry === null ? '' : ' ' + symbols[entry.operation] + ' CF(' + entry.carry + ')';
        expression = hex(entry.lhs) + ' ' + symbols[entry.operation] + ' ' + hex(entry.rhs) + carry + ' = ' + hex(entry.result);
    } else if (shifts.includes(entry.operation)) {
        const carry = entry.carry === null ? '' : ' CF=' + entry.carry;
        expression = hex(entry.lhs) + ', ' + entry.rhs + carry + ' = ' + hex(entry.result);
    } else {
        expression = hex(entry.lhs) + ' → ' + hex(entry.result);
    }
    return <div className="register-readout">
        <span className="register-caption">{'ALU · ' + entry.operation + ' · ' + entry.bits + ' bit'}</span>
        <span className="register-equation">{expression}</span>
    </div>;
}

function RegistersPanel({ eng, isRunning, handleRegChange, handleFlagChange, packFlags, prevRegs }) {
    const e = eng.current;
    const card = name => <RegisterCard key={name} name={name} value={e.reg[name]} changed={!!prevRegs && prevRegs.reg[name] !== e.reg[name]} isRunning={isRunning} onChange={handleRegChange} />;
    const flags = ['CF', 'PF', 'AF', 'ZF', 'SF', 'OF', 'TF', 'IF', 'DF'];
    const address = toHex(calcPhys(e.reg.CS, e.reg.IP), 5).slice(2);
    return (
        <section className="register-panel">
            <div className="bg-slate-950/50 px-4 py-2 border-b border-slate-800">
                <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">Registers</h2>
            </div>
            <div className="register-panel-content">
            <div className="register-section">
                <h3 className="register-section-title register-biu">BIU <span>Bus Interface Unit</span></h3>
                <div className="register-grid-four">{['CS', 'DS', 'SS', 'ES'].map(card)}</div>
                <div className="register-address-row">
                    {card('IP')}
                    <div className="register-readout">
                        <span className="register-caption">Address adder</span>
                        <span className="register-equation">{toHex(e.reg.CS).slice(2) + ':' + toHex(e.reg.IP).slice(2) + ' → ' + address}</span>
                    </div>
                </div>
            </div>
            <div className="register-section">
                <h3 className="register-section-title register-eu">EU <span>Execution Unit</span></h3>
                <div className="register-grid-four">{['AX', 'BX', 'CX', 'DX'].map(card)}</div>
                <div className="register-grid-four">{['SP', 'BP', 'SI', 'DI'].map(card)}</div>
                <AluReadout entry={e.lastAlu} />
            </div>
            <div className="register-section">
                <h3 className="register-section-title register-flags">FLAGS <span>Flag Register</span></h3>
                <div className="register-grid-three">
                    {flags.map(flag => <button key={flag} type="button" disabled={isRunning} aria-pressed={!!e.flags[flag]}
                        onClick={() => handleFlagChange(flag)}
                        className={'register-flag' + (e.flags[flag] ? ' register-flag--set' : '') + (prevRegs && prevRegs.flags[flag] !== e.flags[flag] ? ' register-flag--changed' : '')}>
                        {flag} <strong>{e.flags[flag]}</strong>
                    </button>)}
                </div>
                <div className="register-snapshot" aria-label="16-bit FLAGS snapshot">
                    {packFlags(e).toString(2).padStart(16, '0').replace(/(.{4})/g, '$1 ').trim()}
                </div>
            </div>
            </div>
        </section>
    );
}

function SystemLogs({ ioLogs }) {
    const [maximized, setMaximized] = React.useState(false);
    return (
        <div className={maximized ? "fixed inset-0 z-50 flex flex-col bg-slate-900 text-[10px] font-mono" : "flex min-h-0 flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-900 text-[10px] font-mono shadow-xl"}>
            <div className="flex items-center justify-between border-b border-slate-800 bg-slate-950/50 px-4 py-2">
                <h2 className="text-[10px] font-bold text-fuchsia-400 uppercase tracking-widest font-mono">SYSTEM LOGS</h2>
                <button onClick={() => setMaximized(v => !v)} className="rounded bg-slate-700 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-600">{maximized ? '↙ Restore' : '↗ Max'}</button>
            </div>
            <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto px-3 py-2 text-emerald-400/70">
                {ioLogs.map((log, i) => <div key={i}>{">"} {log}</div>)}
            </div>
        </div>
    );
}

// IBM PC scan codes for common keys
const SCAN_CODES = {
    'Escape': 0x01, '1': 0x02, '2': 0x03, '3': 0x04, '4': 0x05, '5': 0x06,
    '6': 0x07, '7': 0x08, '8': 0x09, '9': 0x0A, '0': 0x0B, '-': 0x0C, '=': 0x0D,
    'Backspace': 0x0E, 'Tab': 0x0F,
    'q': 0x10, 'w': 0x11, 'e': 0x12, 'r': 0x13, 't': 0x14, 'y': 0x15, 'u': 0x16,
    'i': 0x17, 'o': 0x18, 'p': 0x19, '[': 0x1A, ']': 0x1B, 'Enter': 0x1C,
    'a': 0x1E, 's': 0x1F, 'd': 0x20, 'f': 0x21, 'g': 0x22, 'h': 0x23,
    'j': 0x24, 'k': 0x25, 'l': 0x26, ';': 0x27, "'": 0x28, '`': 0x29,
    '\\': 0x2B, 'z': 0x2C, 'x': 0x2D, 'c': 0x2E, 'v': 0x2F, 'b': 0x30,
    'n': 0x31, 'm': 0x32, ',': 0x33, '.': 0x34, '/': 0x35,
    ' ': 0x39,
    'F1': 0x3B, 'F2': 0x3C, 'F3': 0x3D, 'F4': 0x3E, 'F5': 0x3F,
    'F6': 0x40, 'F7': 0x41, 'F8': 0x42, 'F9': 0x43, 'F10': 0x44,
    'ArrowUp': 0x48, 'ArrowLeft': 0x4B, 'ArrowRight': 0x4D, 'ArrowDown': 0x50,
    'Insert': 0x52, 'Delete': 0x53, 'Home': 0x47, 'End': 0x4F,
    'PageUp': 0x49, 'PageDown': 0x51,
};
// Uppercase / shifted chars share scan code with their base key
const SHIFTED_SCAN = {
    'Q':0x10,'W':0x11,'E':0x12,'R':0x13,'T':0x14,'Y':0x15,'U':0x16,'I':0x17,'O':0x18,'P':0x19,
    'A':0x1E,'S':0x1F,'D':0x20,'F':0x21,'G':0x22,'H':0x23,'J':0x24,'K':0x25,'L':0x26,
    'Z':0x2C,'X':0x2D,'C':0x2E,'V':0x2F,'B':0x30,'N':0x31,'M':0x32,
    '!':0x02,'@':0x03,'#':0x04,'$':0x05,'%':0x06,'^':0x07,'&':0x08,'*':0x09,'(':0x0A,')':0x0B,
    '_':0x0C,'+':0x0D,'{':0x1A,'}':0x1B,'|':0x2B,':':0x27,'"':0x28,'~':0x29,'<':0x33,'>':0x34,'?':0x35,
};
// Extended (non-ASCII) keys: char=0, scan in high byte
const EXTENDED_KEYS = new Set(['ArrowUp','ArrowLeft','ArrowRight','ArrowDown','Insert','Delete','Home','End','PageUp','PageDown','F1','F2','F3','F4','F5','F6','F7','F8','F9','F10']);

// ==========================================
// 3. MAIN APP & CPU CORE LOGIC
// ==========================================

export default function Emulator8086() {
    const [code, setCode] = useState(DEFAULT_CODE);
    const [errorMessage, setErrorMessage] = useState(null);
    const [isRunning, setIsRunning] = useState(false);

    const [orgOffset, setOrgOffset] = useState("0x0000");
    const [cpuModel, setCpuModelState] = useState('8086');
    const [memSegStr, setMemSegStr] = useState("0x0000"); 
    const [memOffStr, setMemOffStr] = useState("0x0000");
    const [showMem2, setShowMem2] = useState(false);
    const [memoryRowHeight, setMemoryRowHeight] = useState(MEMORY_ROW_MIN_HEIGHT);
    const memoryWorkspaceRef = useRef(null);
    const [mem2SegStr, setMem2SegStr] = useState("0xB800"); 
    const [mem2OffStr, setMem2OffStr] = useState("0x0000");
    
    const [speedId, setSpeedId] = useState('477');
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [theme, setTheme] = useState(() => localStorage.getItem('web8086emulator-theme') || 'dark');
    const [, setTick] = useState(0);
    const forceRender = () => setTick(t => t + 1);
    useEffect(() => {
        const workspace = memoryWorkspaceRef.current;
        if (!workspace) return undefined;
        const observer = new ResizeObserver(([entry]) => {
            const gap = parseFloat(getComputedStyle(workspace).rowGap) || 0;
            // Use the space available to two panels in both layouts.
            const height = (entry.contentRect.height - 2 * MEMORY_PANEL_CHROME - gap) / 16;
            setMemoryRowHeight(Math.max(MEMORY_ROW_MIN_HEIGHT, Math.floor(height * 100) / 100));
        });
        observer.observe(workspace);
        return () => observer.disconnect();
    }, []);
    useEffect(() => {
        localStorage.setItem('web8086emulator-theme', theme);
    }, [theme]);

    // Logs live in a ref (a bus OUT can fire thousands of times per frame); the panel re-renders once per frame.
    const ioLogsRef = useRef([]);
    const isRunningRef = useRef(false);
    const speedRef = useRef(SPEEDS[0].ips);
    const lastFrameRef = useRef(null);
    const requestRef = useRef(null);
    const prevRegsRef = useRef(null);
    const audioCtxRef = useRef(null);
    const oscRef = useRef(null);
    const busRef = useRef(null);
    const speakerRef = useRef(null);
    const picRef = useRef(null);
    const keyboardDeviceRef = useRef(null); // Ref to the KeyboardDevice instance
    const shiftStateRef = useRef(0);        // Bit0=RShift, Bit1=LShift, Bit2=Ctrl, Bit3=Alt

    const eng = useRef(createEngine());

    const addLog = (msg) => {
        const logs = ioLogsRef.current;
        logs.push(msg);
        if (logs.length > 200) logs.splice(0, logs.length - 200);
        if (!isRunningRef.current) forceRender();
    };
    const clearLogs = () => { ioLogsRef.current = []; };

    const getMemByteSafe = (phys) => {
        if (phys < ADDR_SPACE) return eng.current.mem[phys];
        return null; 
    };

    const handleMemoryChange = (addr, valStr) => {
        let val = parseInt(valStr, 16);
        if (isNaN(val)) val = 0;
        writeMem8Safe(eng.current, addr, val);
        forceRender();
    };

    const handleLoadMemory = (startAddr, data, filename) => {
        const e = eng.current;
        for (let i = 0; i < data.length; i++) {
            writeMem8Safe(e, startAddr + i, data[i]);
        }
        addLog(`Loaded ${data.length} bytes from ${filename} to ${toHex(startAddr, 5)}`);
        forceRender();
    };

    // Load trạng thái JSON (State Parsing) in React JS format
    const loadStateFromJson = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => {
            try {
                const state = JSON.parse(ev.target.result);
                const en = eng.current;
                en.lastAlu = null;

                setIsRunning(false);
                isRunningRef.current = false;
                if (requestRef.current) cancelAnimationFrame(requestRef.current);

                if (state.registers) {
                    for (const [reg, val] of Object.entries(state.registers)) {
                        const r = reg.toUpperCase();
                        if (en.reg[r] !== undefined) {
                            en.reg[r] = parseInt(val, 16) & 0xFFFF;
                        }
                    }
                }

                if (state.flags) {
                    for (const [flg, val] of Object.entries(state.flags)) {
                        const f = flg.toUpperCase();
                        if (en.flags[f] !== undefined) {
                            en.flags[f] = val ? 1 : 0;
                        }
                    }
                }

                if (state.cpu === '8086' || state.cpu === '186') setCpuModel(state.cpu);

                if (state.memory && Array.isArray(state.memory)) {
                    for (const block of state.memory) {
                        if (!block.data) continue;
                        const startAddr = parseInt(block.address, 16) || 0;
                        for (let i = 0; i < block.data.length; i++) {
                            const addr = (startAddr + i) & 0xFFFFF;
                            const val = parseInt(block.data[i], 16) & 0xFF;
                            writeMem8Safe(en, addr, val); 
                        }
                    }
                }

                // States saved before the BIOS moved behind the IVT have no ROM / vectors: install them
                // (without touching the rest of RAM), and restore the cursor they stored separately.
                if (en.mem[0x40] === 0 && en.mem[0x41] === 0 && en.mem[0x42] === 0 && en.mem[0x43] === 0) installRom(en);
                if (state.vga && state.vga.cursorX !== undefined && state.vga.cursorY !== undefined) {
                    setCursor(en, Math.min(Math.max(state.vga.cursorX, 0), VGA_COLS - 1), Math.min(Math.max(state.vga.cursorY, 0), VGA_ROWS - 1));
                }

                addLog(`✅ Nạp thành công State JSON ${state.description ? `(${state.description})` : ''}`);
                setErrorMessage(null);
                forceRender();
            } catch (err) {
                setErrorMessage(`Lỗi nạp file JSON: ${err.message}`);
            }
        };
        reader.readAsText(file);
        e.target.value = null;
    };

    const saveStateToJson = () => {
        const en = eng.current;

        // Collect non-zero memory blocks (scan in 16-byte chunks)
        const CHUNK = 16;
        const memBlocks = [];
        let blockStart = -1;
        let blockData = [];

        const flushBlock = () => {
            if (blockStart >= 0 && blockData.length > 0) {
                memBlocks.push({
                    address: blockStart.toString(16).toUpperCase().padStart(5, '0'),
                    data: blockData.map(b => b.toString(16).toUpperCase().padStart(2, '0'))
                });
            }
            blockStart = -1;
            blockData = [];
        };

        for (let addr = 0; addr < en.mem.length; addr += CHUNK) {
            const end = Math.min(addr + CHUNK, en.mem.length);
            let hasNonZero = false;
            for (let i = addr; i < end; i++) {
                if (en.mem[i] !== 0) { hasNonZero = true; break; }
            }
            if (hasNonZero) {
                if (blockStart < 0) blockStart = addr;
                for (let i = addr; i < end; i++) blockData.push(en.mem[i]);
            } else {
                flushBlock();
            }
        }
        flushBlock();

        const state = {
            description: `Saved at CS:IP ${toHex(en.reg.CS)}:${toHex(en.reg.IP)} on ${new Date().toISOString()}`,
            registers: Object.fromEntries(
                Object.entries(en.reg).map(([k, v]) => [k, v.toString(16).toUpperCase().padStart(4, '0')])
            ),
            flags: Object.fromEntries(
                Object.entries(en.flags).map(([k, v]) => [k, v ? 1 : 0])
            ),
            cpu: en.cpuModel,
            vga: { cursorX: getCursor(en).x, cursorY: getCursor(en).y },
            memory: memBlocks
        };

        const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `8086state_${Date.now()}.json`;
        a.click();
        URL.revokeObjectURL(url);
        addLog(`💾 Đã lưu state JSON (${memBlocks.length} memory blocks)`);
    };

    const handleRegChange = (reg, valStr) => {
        let val = parseInt(valStr.replace(/0x/i, ''), 16);
        if (isNaN(val)) val = 0;
        eng.current.reg[reg] = val & 0xFFFF;
        forceRender();
    };

    const handleFlagChange = (flag) => {
        eng.current.flags[flag] = eng.current.flags[flag] ? 0 : 1;
        forceRender();
    };

    // Single reset path for Reset, Assemble and Boot: rebuilds RAM, BIOS ROM/IVT/BDA and the devices.
    const resetCPU = () => {
        resetMachine(eng.current, { bus: busRef.current });
        shiftStateRef.current = 0;
        lastFrameRef.current = null;
        setErrorMessage(null);
        clearLogs();
    };

    const stopRunning = () => {
        setIsRunning(false);
        isRunningRef.current = false;
        if (requestRef.current) cancelAnimationFrame(requestRef.current);
    };

    const handleReset = () => {
        stopRunning();
        prevRegsRef.current = null;
        resetCPU();
        forceRender();
    };

    const initAudio = () => {
        if (!audioCtxRef.current) audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
        if (audioCtxRef.current.state === 'suspended') audioCtxRef.current.resume();
    };

    const playBeep = (freq) => {
        stopAudio();
        if (!audioCtxRef.current) return;
        const ctx = audioCtxRef.current;
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(freq, ctx.currentTime);
        const gain = ctx.createGain();
        gain.gain.value = 0.1;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        oscRef.current = osc;
    };

    const stopAudio = () => {
        if (oscRef.current) { try { oscRef.current.stop(); } catch { /* oscillator already stopped */ } oscRef.current = null; }
    };

    // ----- Keyboard ------------------------------------------------------------------------
    // The host plays the role of the BIOS keyboard ISR: a browser key event becomes (ASCII, scan code).
    // The pair goes into the BDA buffer for INT 16h, and the scan code is also delivered through the
    // keyboard controller (port 0x60, make code on press / break code on release) with an IRQ1 pulse,
    // so programs that install their own INT 9 handler see real hardware behaviour.
    const KEY_SHIFT_BITS = { Shift: 0, Control: 0x04, Alt: 0x08 };
    const MODIFIER_SCAN = { Control: 0x1D, Alt: 0x38, LeftShift: 0x2A, RightShift: 0x36 };

    const deliverScancode = (code) => {
        keyboardDeviceRef.current.pushScancode(code);
        if (picRef.current) picRef.current.pulseIRQ(1);
    };

    const setShiftState = (mutate) => {
        shiftStateRef.current = mutate(shiftStateRef.current) & 0xFF;
        wb(eng.current, BDA.KBD_FLAGS1, shiftStateRef.current);
    };

    const modifierScan = (e) => (e.key === 'Shift' ? (e.location === 2 ? MODIFIER_SCAN.RightShift : MODIFIER_SCAN.LeftShift) : MODIFIER_SCAN[e.key]);
    const modifierBit = (e) => (e.key === 'Shift' ? (e.location === 2 ? 0x01 : 0x02) : KEY_SHIFT_BITS[e.key]);

    /** Browser key event -> { ascii, scan } or null for keys that produce nothing. */
    const translateKey = (e) => {
        if (e.key.length === 1) {
            let ascii = e.key.charCodeAt(0);
            const scan = SCAN_CODES[e.key] || SCAN_CODES[e.key.toLowerCase()] || SHIFTED_SCAN[e.key] || 0;
            if (ascii > 0x7E) return null;                                       // outside ASCII: the BIOS has no code for it
            if (e.ctrlKey && /^[a-z]$/i.test(e.key)) ascii = e.key.toUpperCase().charCodeAt(0) - 64; // Ctrl+letter = control code
            else if (e.altKey) ascii = 0;                                        // Alt combinations: scan code only
            return { ascii, scan };
        }
        if (e.key === 'Enter') return { ascii: 0x0D, scan: 0x1C };
        if (e.key === 'Backspace') return { ascii: 0x08, scan: 0x0E };
        if (e.key === 'Escape') return { ascii: 0x1B, scan: 0x01 };
        if (e.key === 'Tab') return { ascii: 0x09, scan: 0x0F };
        if (EXTENDED_KEYS.has(e.key)) return { ascii: 0x00, scan: SCAN_CODES[e.key] || 0 };
        return null;
    };

    // One handler on the root element sees every key; it only acts while focus is inside a keyboard-capture
    // region (the VGA screen or the "Type here" field), so typing in the code editor never reaches the emulator.
    const inCaptureRegion = (e) => !!(e.target && e.target.closest && e.target.closest('[data-kbd-capture]'));

    const handleKeyDown = (e) => {
        if (!inCaptureRegion(e)) return;
        if (e.key in KEY_SHIFT_BITS) {
            e.preventDefault();
            setShiftState(s => s | modifierBit(e));
            deliverScancode(modifierScan(e));
            return;
        }
        const key = translateKey(e);
        if (!key) return;
        e.preventDefault(); // keep the page from scrolling / tabbing away
        enqueueKey(eng.current, key.ascii, key.scan);
        deliverScancode(key.scan);
        forceRender();
    };

    const handleKeyUp = (e) => {
        if (!inCaptureRegion(e)) return;
        if (e.key in KEY_SHIFT_BITS) {
            setShiftState(s => s & ~modifierBit(e));
            deliverScancode(modifierScan(e) | 0x80);
            return;
        }
        const key = translateKey(e);
        if (key && key.scan) deliverScancode(key.scan | 0x80);
    };

    // Initialize I/O bus and devices
    if (!busRef.current) {
        const bus = new IOBus();
        const speaker = new SpeakerDevice();
        speaker.playBeep = playBeep;
        speaker.stopAudio = stopAudio;
        const pic = new PIC8259Device();
        const keyboard = new KeyboardDevice();
        bus.register(new NullDevice());
        bus.register(speaker);
        bus.register(new DiskDevice());
        bus.register(keyboard);
        bus.register(pic);
        bus.attach(eng.current);
        bus.onLog = addLog;
        busRef.current = bus;
        speakerRef.current = speaker;
        picRef.current = pic;
        keyboardDeviceRef.current = keyboard;
        resetMachine(eng.current, { bus }); // power-on: BIOS ROM, IVT, BDA, parked at the reset vector
    }

    const getCpuContext = () => ({
        bus: busRef.current,
        pic: picRef.current,
        keyboard: keyboardDeviceRef.current,
        shiftState: shiftStateRef.current,
    });

    const executeStepLocal = () => {
        return executeStep(eng.current, getCpuContext());
    };

    // The run loop stopped because the CPU did: a fatal exception (message from the BIOS) or HLT with nothing to wake it.
    const reportStop = () => {
        const e = eng.current;
        if (e.fault) { setErrorMessage(e.fault); addLog('✖ ' + e.fault); e.fault = null; }
        else addLog('CPU halted (HLT, no interrupt can wake it)');
    };

    const stepUI = () => {
        try {
            const e = eng.current;
            const cs = e.reg.CS, ipBefore = e.reg.IP;
            prevRegsRef.current = { reg: { ...e.reg }, flags: { ...e.flags } };
            const alive = executeStepLocal();
            const ipAfter = e.reg.IP;
            const len = ((ipAfter - ipBefore) & 0xFFFF) || 1;
            const bytes = [];
            for (let i = 0; i < Math.min(len, 8); i++) bytes.push(readMem8(e, calcPhys(cs, (ipBefore + i) & 0xFFFF)));
            addLog(`${toHex(cs)}:${toHex(ipBefore)} | ${bytes.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')}`);
            if (!alive) reportStop();
            forceRender();
        } catch (ex) { setErrorMessage(ex.message); stopRunning(); }
    };

    // Time-based execution: each animation frame retires as many instructions as the selected speed
    // allows for the elapsed time, but never holds the UI thread longer than FRAME_TIME_BUDGET_MS.
    const runLoop = useCallback((timestamp) => {
        if (!isRunningRef.current) return;
        const dt = lastFrameRef.current === null ? 16.7 : Math.min(Math.max(timestamp - lastFrameRef.current, 0), MAX_FRAME_DELTA_MS);
        lastFrameRef.current = timestamp;
        const ips = speedRef.current;
        const budget = ips === Infinity ? Infinity : Math.max(1, Math.round(ips * dt / 1000));
        const deadline = performance.now() + FRAME_TIME_BUDGET_MS;
        let keepRunning = true;
        try {
            for (let n = 0; n < budget; n++) {
                if (!executeStepLocal()) { keepRunning = false; break; }
                if ((n & 0x3FF) === 0x3FF && performance.now() > deadline) break;
            }
        } catch (ex) { setErrorMessage(ex.message); keepRunning = false; }
        refreshTicks(eng.current, Date.now());
        forceRender();
        if (keepRunning) requestRef.current = requestAnimationFrame(runLoop);
        else { stopRunning(); reportStop(); }
    }, []);

    const startRunning = () => {
        prevRegsRef.current = null;
        lastFrameRef.current = null;
        setIsRunning(true); isRunningRef.current = true;
        requestRef.current = requestAnimationFrame(runLoop);
    };

    const toggleRun = () => {
        if (isRunning) stopRunning();
        else startRunning();
    };

    // CPU selector: applies to the emulated CPU immediately (assembling may raise it, see assemble()).
    const setCpuModel = (model) => {
        eng.current.cpuModel = model;
        setCpuModelState(model);
    };

    const assemble = () => {
        try {
            setErrorMessage(null);
            // The ORG field and the CPU selector are only fallbacks: an ORG / `cpu` directive in the
            // source wins, and the assembler reports the load address and CPU level it actually built
            // for. Never re-derive either by re-parsing the source text here.
            const fallbackOrg = parseInt(orgOffset.replace(/0x/i, ''), 16) || 0;
            const assembler = new Assembler8086();
            const binary = assembler.assemble(code, { origin: fallbackOrg, cpu: cpuModel });
            const loadOrigin = assembler.origin;
            const startIP = assembler.entryIP;
            const startCS = assembler.entryCS;
            resetCPU();
            startProgram(eng.current, binary, loadOrigin, startIP, startCS);
            setCpuModel(assembler.cpu);
            addLog(`Assembled: ${binary.length} bytes loaded at ${toHex(loadOrigin, 4)}; entry ${toHex(startCS, 4)}:${toHex(startIP, 4)} (CPU ${assembler.cpu === '186' ? '80186' : '8086'})`);
            assembler.warnings.forEach(w => addLog(`⚠ ${w}`));
            forceRender();
        } catch (err) {
            setErrorMessage(`Assemble error: ${err.message}`);
        }
    };

    const bootFromDisk = () => {
        const e = eng.current;
        if (!hasBootSignature(e.disk)) { setErrorMessage("Boot signature 0xAA55 not found!"); return; }
        resetCPU();
        loadBootSector(e);
        addLog(`BIOS: Booting from disk at ${toHex(BOOT_LOAD_ADDR, 4)} (DL=80h)...`);
        startRunning();
    };

    useEffect(() => {
        speedRef.current = (SPEEDS.find(s => s.id === speedId) || SPEEDS[0]).ips;
    }, [speedId]);

    useEffect(() => {
        return () => { if (requestRef.current) cancelAnimationFrame(requestRef.current); stopAudio(); };
    }, []);

    const e = eng.current;
    const hasBootSig = hasBootSignature(e.disk);
    const cursor = getCursor(e);

    return (
        <div data-theme={theme} className="h-screen min-w-[1480px] overflow-auto bg-slate-950 p-3 font-mono text-slate-200 selection:bg-blue-500/30" onKeyDown={handleKeyDown} onKeyUp={handleKeyUp} tabIndex="0">
            <div className="mx-auto flex h-full min-w-[1450px] flex-col gap-3 outline-none">
                <HeaderControls
                    isRunning={isRunning} assemble={assemble} handleReset={handleReset}
                    toggleRun={toggleRun} stepUI={stepUI}
                    speedId={speedId} setSpeedId={setSpeedId}
                />

                {errorMessage && (
                    <div className="bg-red-950/50 border border-red-500/50 text-red-200 px-4 py-3 rounded-lg shadow-lg flex">
                        <p className="font-bold mr-2">SYSTEM HALT:</p> {errorMessage}
                    </div>
                )}

                <div className="grid min-h-min flex-1 gap-3" style={{ gridTemplateColumns: sidebarCollapsed ? '64px minmax(360px, 0.9fr) minmax(500px, 1.2fr) 260px' : '192px minmax(360px, 0.9fr) minmax(500px, 1.2fr) 260px' }}>
                    <ToolSidebar isRunning={isRunning} initAudio={initAudio} bootFromDisk={bootFromDisk} loadStateFromJson={loadStateFromJson} saveStateToJson={saveStateToJson} eng={eng} hasBootSig={hasBootSig} speakerRef={speakerRef} collapsed={sidebarCollapsed} setCollapsed={setSidebarCollapsed} theme={theme} setTheme={setTheme} orgOffset={orgOffset} setOrgOffset={setOrgOffset} cpuModel={cpuModel} setCpuModel={setCpuModel} />

                    <div className="grid min-h-0 grid-rows-[minmax(0,1fr)_minmax(130px,0.32fr)] gap-3">
                        <CodeEditor code={code} setCode={setCode} />
                        <SystemLogs ioLogs={ioLogsRef.current} />
                    </div>

                    <div className="grid min-h-min grid-rows-[auto_minmax(min-content,1fr)] gap-3">
                        <VGAMonitor memory={e.mem} cs={e.reg.CS} ip={e.reg.IP} cursorX={cursor.x} cursorY={cursor.y} />
                        <div ref={memoryWorkspaceRef} className="flex min-h-min flex-col gap-3" style={{ '--memory-row-height': memoryRowHeight + 'px' }}>
                        <MemoryViewer 
                            title="Memory View 1" 
                            getMemByte={getMemByteSafe} 
                            memSegStr={memSegStr} setMemSegStr={setMemSegStr} 
                            memOffStr={memOffStr} setMemOffStr={setMemOffStr} 
                            hasToggle={true} isToggled={showMem2} onToggle={setShowMem2}
                            onMemoryChange={handleMemoryChange} isRunning={isRunning}
                            onLoadMemory={handleLoadMemory} className="flex-1" fixedRows={showMem2 ? 8 : undefined} rowHeight={memoryRowHeight}
                        />
                        {showMem2 && (
                            <MemoryViewer 
                                title="Memory View 2" 
                                getMemByte={getMemByteSafe} 
                                memSegStr={mem2SegStr} setMemSegStr={setMem2SegStr} 
                                memOffStr={mem2OffStr} setMemOffStr={setMem2OffStr} 
                                onMemoryChange={handleMemoryChange} isRunning={isRunning}
                                onLoadMemory={handleLoadMemory} className="flex-1" fixedRows={8} rowHeight={memoryRowHeight}
                            />
                        )}
                        </div>
                    </div>

                    <div className="workspace-right-column flex min-h-0 flex-col gap-3 overflow-y-auto">
                        <div className="shrink-0"><RegistersPanel eng={eng} isRunning={isRunning} handleRegChange={handleRegChange} handleFlagChange={handleFlagChange} packFlags={packFlags} prevRegs={prevRegsRef.current} /></div>
                        <div className="shrink-0"><IOPortPanel bus={busRef.current} addLog={addLog} /></div>
                        <KeyboardPanel eng={eng} forceRender={forceRender} />
                    </div>
                </div>
            </div>
            <style>{`
                @keyframes cursor-blink {
                    0%, 49% { opacity: 1; }
                    50%, 100% { opacity: 0; }
                }
                .animate-cursor-blink { animation: cursor-blink 1s step-end infinite; }
                .custom-scrollbar::-webkit-scrollbar { width: 4px; height: 4px; }
                .custom-scrollbar::-webkit-scrollbar-thumb { background: #334155; border-radius: 10px; }
            `}</style>
        </div>
    );
}
