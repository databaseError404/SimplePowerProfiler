#include "common.h"
#include "i2c_dev.h"
#include "uart_rx.h"

#define UART_RX_PIN              GPIO_Pin_4 /* UART0 RX on PB4; no remap */
#define UART_RX_RING_SIZE        1024U
#define UART_RX_RING_MASK        (UART_RX_RING_SIZE - 1U)
#define UART_RX_FRAME_MAX        62U
#define UART_RX_IDLE_TICKS       (FREQ_SYS / 500U) /* 2 ms */
#define UART_RX_DRAIN_LIMIT      UART_FIFO_SIZE

#if (UART_RX_RING_SIZE & UART_RX_RING_MASK)
#error "UART RX ring size must be a power of two"
#endif

static uint8_t uart_rx_ring[UART_RX_RING_SIZE];
static volatile uint16_t uart_rx_wr;
static volatile uint16_t uart_rx_rd;
static volatile uint32_t uart_rx_last_tick;
static volatile uint32_t uart_rx_dropped_bytes;
static volatile uint32_t uart_rx_overrun_events;
static volatile uint32_t uart_rx_line_errors;
static volatile uint8_t uart_rx_capture;
static volatile uint8_t uart_rx_host_active;
static volatile uint8_t uart_rx_disconnect_pending;
static uint8_t uart_rx_analog_active;
static uint32_t uart_rx_armed_baud;

static int UART0RxGetDivisor(uint32_t baud, uint16_t *divisor)
{
    uint32_t div;
    uint32_t target_clock;
    uint32_t error;

    if(baud < 300U || baud > 921600U)
        return 0;

    /* UART baud = 60 MHz / (8 * divisor), rounded to nearest divisor. */
    div = ((FREQ_SYS / 8U) + (baud / 2U)) / baud;
    if(div == 0U || div > 0xFFFFU)
        return 0;

    target_clock = baud * 8U * div;
    error = (target_clock > FREQ_SYS) ? target_clock - FREQ_SYS : FREQ_SYS - target_clock;
    /* Relative error against the requested baud must be no more than 2%. */
    if(error * 50U > target_clock)
        return 0;

    *divisor = (uint16_t)div;
    return 1;
}

static void UART0RxRingPush(uint8_t byte)
{
    uint16_t wr = uart_rx_wr;
    uint16_t rd = uart_rx_rd;

    if((uint16_t)(wr - rd) >= UART_RX_RING_SIZE) {
        uart_rx_dropped_bytes++;
        return;
    }

    uart_rx_ring[wr & UART_RX_RING_MASK] = byte;
    __asm volatile("fence w,w" ::: "memory");
    uart_rx_wr = (uint16_t)(wr + 1U);
    uart_rx_last_tick = GetSysTickCnt();
}

static void UART0RxCountLineStatus(uint8_t lsr)
{
    if(lsr & RB_LSR_OVER_ERR)
        uart_rx_overrun_events++;
    if(lsr & (RB_LSR_FRAME_ERR | RB_LSR_PAR_ERR | RB_LSR_BREAK_ERR))
        uart_rx_line_errors++;
}

/* Read LSR even with an empty FIFO, then drain at most the hardware FIFO depth. */
static void UART0RxDrainFifo(uint8_t keep_bytes)
{
    uint8_t budget = UART_RX_DRAIN_LIMIT;
    uint8_t lsr = R8_UART0_LSR;

    UART0RxCountLineStatus(lsr);
    while(budget && (lsr & RB_LSR_DATA_RDY) && R8_UART0_RFC) {
        uint8_t byte = R8_UART0_RBR;
        budget--;
        if(keep_bytes && uart_rx_capture && uart_rx_host_active && uart_rx_analog_active)
            UART0RxRingPush(byte);
        if(!budget)
            break;
        lsr = R8_UART0_LSR;
        UART0RxCountLineStatus(lsr);
    }
}

/* Stop the peripheral interrupt source while preserving the collected ring tail. */
static void UART0RxStopCapture(void)
{
    PFIC_DisableIRQ(UART0_IRQn);
    R8_UART0_IER = 0;
    if(uart_rx_capture)
        UART0RxDrainFifo(1);
    uart_rx_capture = 0;
    R8_UART0_MCR = 0; /* no DTR/RTS, TX, or modem control */
}

static void UART0RxStartCapture(void)
{
    uint16_t divisor;

    if(!uart_rx_armed_baud || !uart_rx_host_active || uart_rx_disconnect_pending || !uart_rx_analog_active)
        return;
    if(!UART0RxGetDivisor(uart_rx_armed_baud, &divisor)) {
        uart_rx_armed_baud = 0;
        return;
    }

    PFIC_DisableIRQ(UART0_IRQn);
    R8_UART0_IER = 0;
    R8_UART0_MCR = 0;
    R16_PIN_ALTERNATE &= (uint16_t)~(RB_PIN_UART0 | RB_PIN_U0_INV);
    GPIOB_ModeCfg(UART_RX_PIN, GPIO_ModeIN_PU);
    R8_UART0_DIV = 1;
    R16_UART0_DL = divisor;
    R8_UART0_ADR = 0xFFU; /* disable address matching */
    R8_UART0_LCR = RB_LCR_WORD_SZ; /* fixed 8N1 */
    R8_UART0_FCR = RB_FCR_FIFO_EN | RB_FCR_RX_FIFO_CLR | (UART_4BYTE_TRIG << 6);
    R8_UART0_MCR = RB_MCR_INT_OE;
    uart_rx_last_tick = GetSysTickCnt();
    uart_rx_capture = 1;
    R8_UART0_IER = RB_IER_LINE_STAT | RB_IER_RECV_RDY; /* RX only */
    PFIC_EnableIRQ(UART0_IRQn);
}

static void UART0RxResetRing(void)
{
    uint16_t wr = uart_rx_wr;
    __asm volatile("fence w,w" ::: "memory");
    uart_rx_rd = wr;
}

/* UART0 IRQ stays bounded: one LSR check and no more than eight RBR reads. */
__INTERRUPT
__HIGH_CODE
void UART0_IRQHandler(void)
{
    (void)R8_UART0_IIR; /* acknowledge/identify the pending source */
    UART0RxDrainFifo(1); /* also clears/counts line status when RFC is zero */
}

void UART0RxHostSetActive(uint8_t active)
{
    if(active) {
        uart_rx_host_active = 1;
    } else {
        /* USB ISR-safe: the RX IRQ stops storing bytes immediately. */
        uart_rx_host_active = 0;
        uart_rx_capture = 0;
        uart_rx_disconnect_pending = 1;
    }
}

void UART0RxTask(void)
{
    if(uart_rx_disconnect_pending) {
        UART0RxStopCapture();
        R8_UART0_FCR = RB_FCR_FIFO_EN | RB_FCR_RX_FIFO_CLR | (UART_4BYTE_TRIG << 6);
        UART0RxResetRing();
        uart_rx_armed_baud = 0;
        uart_rx_disconnect_pending = 0;
    }
}

void UART0RxAnalogPause(void)
{
    UART0RxStopCapture();
    uart_rx_analog_active = 0;
}

void UART0RxAnalogStarted(void)
{
    uart_rx_analog_active = 1;
    uart_rx_dropped_bytes = 0;
    uart_rx_overrun_events = 0;
    uart_rx_line_errors = 0;
    UART0RxStartCapture();
}

void UART0RxAnalogStopped(void)
{
    UART0RxStopCapture();
    uart_rx_analog_active = 0;
    uart_rx_armed_baud = 0;
}

int UART0RxSetBaud(uint32_t baud)
{
    uint16_t divisor;
    uint16_t pending;

    if(baud == 0U) {
        UART0RxStopCapture();
        uart_rx_armed_baud = 0;
        return 1;
    }
    if(!UART0RxGetDivisor(baud, &divisor))
        return 0;

    pending = (uint16_t)(uart_rx_wr - uart_rx_rd);
    if(!uart_rx_host_active || uart_rx_disconnect_pending || uart_rx_analog_active ||
       uart_rx_capture || pending)
        return 0;

    /* Configuration only arms a future analog record; it never starts RX here. */
    UART0RxStopCapture();
    uart_rx_armed_baud = baud;
    /* Close the DTR-low race between validation and committing the arm. */
    if(!uart_rx_host_active || uart_rx_disconnect_pending) {
        uart_rx_armed_baud = 0;
        return 0;
    }
    return 1;
}

uint32_t UART0RxGetArmedBaud(void)
{
    if(!uart_rx_host_active || uart_rx_disconnect_pending)
        return 0;
    return uart_rx_armed_baud;
}

void UART0RxGetCounters(uint32_t *dropped, uint32_t *overruns, uint32_t *line_errors)
{
    if(dropped)
        *dropped = uart_rx_dropped_bytes;
    if(overruns)
        *overruns = uart_rx_overrun_events;
    if(line_errors)
        *line_errors = uart_rx_line_errors;
}

int UART0RxHostCanSend(void)
{
    return uart_rx_host_active && !uart_rx_disconnect_pending;
}

int UART0RxReadFrame(uint8_t *out, uint8_t max_len)
{
    uint16_t available;
    uint16_t count;
    uint16_t rd;
    uint16_t n;
    uint8_t payload_max;
    uint32_t now;
    uint32_t last;

    if(!out || max_len <= 2U || !UART0RxHostCanSend())
        return 0;

    payload_max = (uint8_t)(max_len - 2U);
    if(payload_max > UART_RX_FRAME_MAX)
        payload_max = UART_RX_FRAME_MAX;

    available = (uint16_t)(uart_rx_wr - uart_rx_rd);
    if(!available)
        return 0;
    count = (available > payload_max) ? payload_max : available;

    if(uart_rx_capture && count < payload_max) {
        now = GetSysTickCnt();
        last = uart_rx_last_tick;
        if((uint32_t)(now - last) < UART_RX_IDLE_TICKS)
            return 0;
    }

    rd = uart_rx_rd;
    __asm volatile("fence r,rw" ::: "memory");
    out[0] = (uint8_t)count;
    out[1] = CMD_DEV_UART_RX;
    for(n = 0; n < count; n++)
        out[n + 2U] = uart_rx_ring[(rd + n) & UART_RX_RING_MASK];

    /* If disconnect interrupted the copy, the pending cleanup may discard it. */
    if(!UART0RxHostCanSend())
        return 0;
    __asm volatile("fence r,rw" ::: "memory");
    uart_rx_rd = (uint16_t)(rd + count);
    return (int)(count + 2U);
}
