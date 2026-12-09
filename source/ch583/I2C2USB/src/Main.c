/*
 * File Name          : Main.c
 */

#include "common.h"
#include "app_drv_fifo.h"
#include "app_usb.h"
#include "i2c_dev.h"
#include "uart_rx.h"

#define STATUS_LED_PIN                  GPIO_Pin_8
#define STATUS_LED_TOGGLE_PERIOD_TICKS  (FREQ_SYS / 2U)

int old_send_len;

app_drv_fifo_t app_tx_fifo;
uint8_t app_tx_buffer[APP_TX_BUFFER_LENGTH];

static uint32_t status_led_last_toggle;

static void StatusLedInit(void)
{
  // The WeAct CH57x/CH58x Core Board LED is connected to PA8 and is active low.
  GPIOA_SetBits(STATUS_LED_PIN);
  GPIOA_ModeCfg(STATUS_LED_PIN, GPIO_ModeOut_PP_5mA);
  status_led_last_toggle = GetSysTickCnt();
}

static void StatusLedTask(void)
{
  uint32_t now = GetSysTickCnt();

  if((uint32_t)(now - status_led_last_toggle) >= STATUS_LED_TOGGLE_PERIOD_TICKS) {
    status_led_last_toggle = now;
    GPIOA_InverseBits(STATUS_LED_PIN);
  }
}

/*********************************************************************
 * @fn      USBSendData
 *
 * @brief   Send data to the host
 *
 * @return  data send
 */
#if USE_RAM_CODE
__HIGH_CODE
#endif
int USBSendData(void)
{
    if((R8_UEP1_CTRL & MASK_UEP_T_RES) == UEP_T_RES_ACK) {
        return 1;
    }
    int len = app_drv_fifo_length(&app_tx_fifo);
    if(len) {
        if(len > MAX_TX_PACKET_SIZE){
            len = MAX_TX_PACKET_SIZE;
        }
        if(app_drv_fifo_read(&app_tx_fifo, &EP1_Databuf[MAX_PACKET_SIZE], (uint16_t *)&len) == APP_DRV_FIFO_RESULT_SUCCESS) {
            old_send_len = len;
            // DevEP2_IN_Deal(len);
            R8_UEP1_T_LEN = (UINT8)len;
            PFIC_DisableIRQ(USB_IRQn);
            R8_UEP1_CTRL = (R8_UEP1_CTRL & (~MASK_UEP_T_RES)) | UEP_T_RES_ACK;
            PFIC_EnableIRQ(USB_IRQn);
        }
    } else {
      /* The shared FIFO is empty, so a UART frame cannot split another frame. */
      len = app_cmd_len ? 0 : UART0RxReadFrame(&EP1_Databuf[MAX_PACKET_SIZE], MAX_TX_PACKET_SIZE);
      if(len) {
        PFIC_DisableIRQ(USB_IRQn);
        if(UART0RxHostCanSend()) {
          old_send_len = len;
          R8_UEP1_T_LEN = (UINT8)len;
          R8_UEP1_CTRL = (R8_UEP1_CTRL & (~MASK_UEP_T_RES)) | UEP_T_RES_ACK;
        } else {
          /* A session reset raced the copy; leave EP1 NAK and discard pending RX. */
          R8_UEP1_T_LEN = 0;
        }
        PFIC_EnableIRQ(USB_IRQn);
      } else if(old_send_len == MAX_TX_PACKET_SIZE) {
        /* Terminate a full USB transfer only when neither source has data ready. */
        old_send_len = 0;
        R8_UEP1_T_LEN = 0;
        PFIC_DisableIRQ(USB_IRQn);
        R8_UEP1_CTRL = (R8_UEP1_CTRL & (~MASK_UEP_T_RES)) | UEP_T_RES_ACK;
        PFIC_EnableIRQ(USB_IRQn);
      }
    }
    return 0;
}

void DebugInit( void )
{
  GPIOA_SetBits( GPIO_Pin_9 );
  GPIOA_ModeCfg( GPIO_Pin_8, GPIO_ModeIN_PU );
  GPIOA_ModeCfg( GPIO_Pin_9, GPIO_ModeOut_PP_5mA );
  UART1_DefInit();
}
#if USE_RAM_CODE
/*********************************************************************
 * @fn      Main_Circulation
 *
 * @brief   Main loop
 *
 * @return  none
 */
__HIGH_CODE
__attribute__((noinline))
void Main_Circulation(void)
{
  while(1)
  {
    UART0RxTask();
    if(app_cmd_len) {
      if(app_cmd_len > 1) {
        int len = cmd_decode(&send_pkt, (blk_rx_pkt_t *)app_cmd_buf, app_cmd_len);
        if(len) {
          if(app_drv_fifo_write(&app_tx_fifo, (uint8_t *)&send_pkt, (uint16_t *)&len) != APP_DRV_FIFO_RESULT_SUCCESS) {
            PRINT("CMD: Out buffer overflow!\r\n");
          }
        }
      }
      app_cmd_len = 0;
    };
#if USE_I2C_DEV
    I2CDevTask();
#endif
    USBSendData();
    StatusLedTask();
  }
}
#endif

int main()
{
#if(defined(DCDC_ENABLE)) && (DCDC_ENABLE == TRUE) // Run 375 ksps to USB - Average 12 mA, if DC-DC On: 10 mA
  PWR_DCDCCfg(ENABLE);
#endif
  SetSysClock( CLK_SOURCE_PLL_60MHz );
#ifdef DEBUG
  DebugInit();  //PA9
#endif

  PRINT("\nStart\n");
  app_drv_fifo_init(&app_tx_fifo, app_tx_buffer, APP_TX_BUFFER_LENGTH);
#ifdef GPIO_TEST
  GPIOB_ModeCfg(GPIO_TEST, GPIO_ModeOut_PP_5mA);
#endif
  InitSysTickCnt();
  StatusLedInit();
#if USE_I2C_DEV
  I2CDevInit();
#endif
  app_usb_init();
#if USE_RAM_CODE
  Main_Circulation();
#else
  while(1)
  {
    UART0RxTask();
    if(app_cmd_len) {
      if(app_cmd_len > 1) {
#if  DEBUG_USB
        PRINT("cmd[%d]: %02x,%02x", app_cmd_len, app_cmd_buf[0], app_cmd_buf[1]);
        int len = 2;
        for(; len < app_cmd_len; len++)
          PRINT(",%02x", app_cmd_buf[len]);
        PRINT("\n");
#endif
        int len = cmd_decode(&send_pkt, (blk_rx_pkt_t *)app_cmd_buf, app_cmd_len);
        if(len) {
          if(app_drv_fifo_write(&app_tx_fifo, (uint8_t *)&send_pkt, (uint16_t *)&len) != APP_DRV_FIFO_RESULT_SUCCESS) {
            PRINT("CMD: Out buffer overflow!\r\n");
          }
        }
      }
      app_cmd_len = 0;
    };
#if USE_I2C_DEV
    I2CDevTask();
#endif
    USBSendData();
    StatusLedTask();
#if  DEBUG_USB
    if(debug_usb) {
      PRINT("usb: %02x\n", debug_usb);
      debug_usb = 0;
    }
#endif
  }
#endif // USE_RAM_CODE
}
