; HLT as "sleep until an interrupt": the CPU idles in HLT and the keyboard wakes it.
;
; The program installs its own INT 9 (keyboard) handler, unmasks IRQ1 on the 8259 PIC and
; waits with HLT. A key press raises IRQ1; the handler reads the scan code from port 60h
; and signals the main loop. HLT with interrupts disabled (or with nothing able to wake
; the CPU) stops the emulator, which is how this program ends.
ORG 100h

    xor ax, ax
    mov es, ax
    cli
    mov word PTR [es:9*4], kbd_isr      ; INT 9 = IRQ1 = keyboard
    mov [es:9*4+2], cs
    in al, 21h                     ; PIC interrupt mask register
    and al, 0FDh                    ; clear bit 1: unmask IRQ1
    out 21h, al
    sti

    mov si, OFFSET waiting
    call print

wait_for_key:
    hlt                             ; sleep until an interrupt arrives
    cmp byte PTR [scan], 0
    je wait_for_key                 ; woken by something else: sleep again

    mov si, OFFSET got_key
    call print
    cli
    hlt                             ; IF = 0: nothing can wake the CPU, the emulator stops

kbd_isr:
    push ax
    in al, 60h                     ; scan code from the keyboard controller
    test al, 80h                   ; bit 7 = key release, ignore
    jnz kbd_done
    mov [cs:scan], al
kbd_done:
    mov al, 20h                    ; end of interrupt
    out 20h, al
    pop ax
    iret

print:                              ; print the zero-terminated string at DS:SI
    lodsb
    cmp al, 0
    je print_end
    mov ah, 0Eh
    int 10h
    jmp print
print_end:
    ret

scan    db 0
waiting db 'Press a key...', 13, 10, 0
got_key db 'Key!', 0
