
ORG 100h

    ; Clear screen (INT 10h AH=06, AL=0 = clear all)
    mov ax, 0600h
    mov bh, 07h        ; White on black attribute
    mov cx, 0000h      ; Top-left corner (row 0, col 0)
    mov dx, 184Fh      ; Bottom-right corner (row 24, col 79)
    int 10h

    ; Move cursor to row 0, col 0
    mov ah, 02h
    mov bh, 00h
    mov dh, 00h
    mov dl, 00h
    int 10h

    ; Print the prompt string
    mov si, OFFSET prompt
print_prompt:
    lodsb               ; Load next char from [SI] into AL
    cmp al, 0
    je read_loop        ; Stop at null terminator
    mov ah, 0Eh        ; Teletype output
    mov bh, 00h
    int 10h
    jmp print_prompt

    ; Main keyboard echo loop
read_loop:
    mov ah, 00h        ; INT 16h AH=0: wait for and read a key
    int 16h             ; AL = ASCII char, AH = scan code

    cmp al, 1Bh        ; ESC key?
    je done             ; Yes — stop

    mov ah, 0Eh        ; INT 10h AH=0Eh: teletype output
    mov bh, 00h
    int 10h             ; Display the character

    jmp read_loop       ; Back for next key

done:
    hlt

prompt:
    db 'Keyboard echo demo - type anything, ESC to stop', 13, 10
    db '> ', 0