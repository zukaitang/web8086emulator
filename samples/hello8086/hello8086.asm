ORG 100h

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

hello8086:
	dw 0C48h ; 'H' (Light Red)
	dw 0E65h ; 'e' (Yellow)
	dw 0A6Ch ; 'l' (Light Green)
	dw 0B6Ch ; 'l' (Light Cyan)
	dw 096Fh ; 'o' (Light Blue)
	dw 0020h ; ' ' (Space)
	dw 0D38h ; '8' (Light Magenta)
	dw 0C30h ; '0' (Light Red)
	dw 0E38h ; '8' (Yellow)
	dw 0A36h ; '6' (Light Green)
