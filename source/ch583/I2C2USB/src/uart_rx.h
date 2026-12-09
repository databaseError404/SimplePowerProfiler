#ifndef UART_RX_H_
#define UART_RX_H_

#include <stdint.h>

/* USB ISR callbacks only set flags; main-loop code performs cleanup. */
void UART0RxHostSetActive(uint8_t active);
void UART0RxTask(void);

/* Analog sampler lifecycle hooks. */
void UART0RxAnalogPause(void);
void UART0RxAnalogStarted(void);
void UART0RxAnalogStopped(void);

/* baud==0 always disarms; nonzero values are accepted only before a new record. */
int UART0RxSetBaud(uint32_t baud);
uint32_t UART0RxGetArmedBaud(void);
void UART0RxGetCounters(uint32_t *dropped, uint32_t *overruns, uint32_t *line_errors);

/* Read one complete [N, 0x3C, data...] USB packet, at most max_len bytes. */
int UART0RxReadFrame(uint8_t *out, uint8_t max_len);
/* Recheck session state immediately before arming EP1 IN. */
int UART0RxHostCanSend(void);

#endif /* UART_RX_H_ */
