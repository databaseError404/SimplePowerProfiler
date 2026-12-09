# BUILD_NOTES.md — сборка CH582F firmware `I2C2USB`: тулчейн, пути, грабли

Инструкция по сборке и прошивке CH582F на Windows 11. Исторический отчёт Этапа 1 описывает побайтовое
воспроизведение baseline. Актуальные образы с UART и их хеши приведены в [описании Этапа 5](stage5-uart-protocol.md#сборка-и-проверка).

Связанные файлы: [PLAN.md](../PLAN.md) (этапы), [docs/stage1-baseline.md](stage1-baseline.md) (результаты
Этапа 1: размеры, хеши, измерения), [docs/IMPORT_NOTES.md](IMPORT_NOTES.md) (что и откуда импортировано).

---

## 1. Быстрый старт

```bash
# Git Bash из корня репозитория
BUILD_ROOT=build/stage5 bash tools/stage1/build_baseline.sh
# результат: build/stage5/build.log
#            build/stage5/I2C2USB/obj/I2C2USB.{elf,bin,hex,map,lst}
```

Скрипт сам находит тулчейн и make по путям из раздела 2 (переопределяются переменными `MR_ROOT`,
`GCC_FLAVOR=gcc8|gcc12|gcc15`, `BUILD_ROOT`, `NO_CLEAN=1`). Сборка идёт **out-of-tree** в `BUILD_ROOT`
(без переменной — `build/stage1/`), исходники и отслеживаемые `obj/I2C2USB.{bin,hex}` не перезаписываются.
MounRiver Studio 2, напротив, при сборке конфигурации `obj` создаёт образы непосредственно в `source/ch583/I2C2USB/obj/`.

---

## 2. Где лежит тулчейн (в PATH его нет)

`where riscv-none-embed-gcc` и `which make` ничего не находят — MounRiver Studio 2 держит инструменты
внутри своего каталога. Проверенные пути (Windows 11, этот ПК):

| Что | Путь | Версия |
|---|---|---|
| GCC (используется проектом) | `C:\MounRiver\MounRiver_Studio2\resources\app\resources\win32\components\WCH\Toolchain\RISC-V Embedded GCC\bin\riscv-none-embed-gcc.exe` | xPack GNU RISC-V Embedded GCC **8.2.0** (objcopy 2.32) |
| GCC 12 (альтернатива) | `…\Toolchain\RISC-V Embedded GCC12\bin\riscv-wch-elf-gcc.exe` | 12.2.0 |
| GCC 15 (альтернатива) | `…\Toolchain\RISC-V Embedded GCC15\bin\riscv32-wch-elf-gcc.exe` | 15.2.0 |
| make | `C:\MounRiver\MounRiver_Studio2\resources\app\resources\win32\others\Build_Tools\Make\bin\make.exe` | GNU Make 4.2.1 |
| Архивы тулчейнов (если каталог отсутствует) | `…\components\WCH\Toolchain\*.7z` (`RISC-V Embedded GCC.7z` и др.) | — |
| Установленная IDE | `C:\MounRiver\MounRiver_Studio2\MounRiver Studio 2.exe` (`resources/app/package.json`: version `1.80.2`) | — |

Как это было найдено (повторить, если пути изменятся):

```bash
ls /c/MounRiver                       # -> MounRiver_Studio2
cmd //c "dir /b /s C:\MounRiver\MounRiver_Studio2\*gcc*.exe"     # три тулчейна
find "/c/MounRiver" -iname "make.exe" # ...\others\Build_Tools\Make\bin\make.exe
```

Полезно: `…\Toolchain\sub_manifest.json` перечисляет компоненты (`GCC8` → `./RISC-V Embedded GCC` и т.д.) —
это надёжнее, чем угадывать каталоги.

---

## 3. Что и чем собирается

Проект — Eclipse CDT managed build (`source/ch583/I2C2USB/.project`, `.cproject`):

| Параметр | Значение |
|---|---|
| Конфигурация | одна, имя `obj` |
| Префикс команд | `riscv-none-embed-` (`option.command.prefix`) |
| Компиляция | `-march=rv32imac -mabi=ilp32 -mcmodel=medany -msmall-data-limit=8 -mno-save-restore -fmax-errors=20 -Os -fmessage-length=0 -fsigned-char -ffunction-sections -fdata-sections -fno-common -g -DDEBUG=1 -std=gnu99` |
| Include | `StdPeriphDriver/inc`, `RVMSIS` |
| Линковка | `-T Ld/Link.ld -nostartfiles -Xlinker --gc-sections --specs=nano.specs --specs=nosys.specs -lISP583 -lm` + `-Xlinker --print-memory-usage` |
| Post-build | `objcopy -O ihex` → `.hex`, `objcopy -O binary` → `.bin`, `objdump` → `.lst`, `size` |
| Сборка ассемблера | `Startup/startup_CH583.S` с `-x assembler-with-cpp` |

Единицы компиляции (ровно этот список, не все файлы в каталогах):

* `src/`: `Main.c`, `app_drv_fifo.c`, `app_usb.c`, `cmd_decode.c`, `crc16.c`, `i2c_dev.c`, `i2cbus.c`, `uart_rx.c`, `utils.c`;
* `StdPeriphDriver/`: `CH58x_adc.c`, `CH58x_clk.c`, `CH58x_flash.c`, `CH58x_gpio.c`, `CH58x_pwr.c`,
  `CH58x_sys.c`, `CH58x_timer0.c`, `CH58x_uart0.c`, `CH58x_uart1.c`;
* `RVMSIS/core_riscv.c`, `Startup/startup_CH583.S`.

Обязательные бинарные зависимости: `StdPeriphDriver/libISP583.a` (прекомпилированная, в репозитории),
`Ld/Link.ld`.

---

## 4. Главная грабля: makefile в репозитории нет

MRS генерирует makefile-файлы **в `obj/`** (`makefile`, `objects.mk`, `sources.mk`,
`src/subdir.mk`, `StdPeriphDriver/subdir.mk`, `Startup/subdir.mk`, `RVMSIS/subdir.mk`), а `.gitignore`
проекта игнорирует `/source/ch583/I2C2USB/obj/*` (кроме отслеживаемых `I2C2USB.bin/.hex`). Поэтому после
клонирования в `obj/` лежат только `.bin/.hex`, и запускать `make` не на чем.

Что сделано вместо этого: сгенерированные MRS-файлы взяты из соседнего проекта
(`D:\2026\PowerProfiler\SimplePowerProfiler\source\ch583\I2C2USB\obj\`, заголовок «MRS Version: 2.5.0»)
и сохранены как шаблоны `tools/stage1/makefiles/*.tmpl` с подстановками:

* `@PROJ@` — путь проекта в Windows-виде с прямыми слэшами (для `-I`),
* `@PROJ_WIN@` — тот же путь с обратными слэшами (как писала MRS для `-T`/`-L`).

Альтернативы, если шаблоны устареют: открыть проект в MounRiver Studio 2 (IDE перегенерирует `obj/*.mk`),
либо собрать вручную по флагам из `.cproject` (все нужные значения там есть — см. таблицу выше).

---

## 5. Грабли, проверенные на практике

1. **Тулчейн и make не в PATH** — брать по путям из раздела 2 или через `MR_ROOT`.
2. **Пути в makefile абсолютные** — сгенерированный makefile содержит пути того каталога, где проект
   собирали. Копировать его «как есть» между каталогами нельзя: нужно подставить свой путь
   (`build_baseline.sh` делает это на каждом запуске).
3. **Windows-вид путей для `-I`/`-T`/`-L`** — использовать `d:/...` (или `d:\...`), иначе MSYS-пути
   (`/d/...`) попадут в компилятор как есть.
4. **Подстановка обратных слэшей в `sed`** — в RHS `\2` трактуется как обратная ссылка; при подстановке
   путей с `\` их надо экранировать (`build_baseline.sh`: `PROJ_WIN_BACK_SED`).
5. **Сборка в `obj/` проекта обновляет отслеживаемые `I2C2USB.bin/.hex`.** Для проверочной сборки без изменения
   образов используйте `BUILD_ROOT=build/stage5` и скрипт из раздела 1.
6. **`.hex` пишется с CRLF, в репозитории LF.** При сравнении нормализуйте окончания строк; совпадение
   записей Intel HEX не требует совпадения хеша текстового файла с CRLF.
7. **`-DDEBUG=1` в сборке** — включает UART1 на PA8/PA9 (`DebugInit()`), блокирующий `printf`
   в `_write()` и мигание LED на PA8. Это влияет на карту пинов (см. `docs/stage1-baseline.md`, раздел 2).
8. **GCC12/15 не проверены на этой прошивке** — скрипт умеет подменить префикс (`GCC_FLAVOR=gcc12|gcc15`),
   но результат не сверялся с `.bin` из репозитория. Для сверки использовать `gcc8`.
9. **Среда Git Bash иногда не может запустить процесс** — периодические
   `fatal error - add_item ("\??\C:\Program Files\Git", "/", ...) failed` при вызове Windows-бинарей
   (`python`, `powershell`). Помогает повторный запуск команды или обёртка `cmd //c "..."`.
10. **Кодировка вывода Python** — для русских сообщений в консоли задавать
    `PYTHONIOENCODING=utf-8` (иначе `UnicodeEncodeError`/кракозябры в cp866/cp1251).

---

## 6. Проверка результата сборки

```bash
# размеры и регионы (печатает сам линкер, есть в build/stage1/build.log)
grep -A3 "Memory region" build/stage1/build.log

# хеши и сверка с отслеживаемыми файлами (делает build_baseline.sh в конце)
sha256sum build/stage1/I2C2USB/obj/I2C2USB.{elf,bin,hex}
```

В логе нет строк вызова компилятора: в MRS-рецептах они начинаются с `@` (echo подавлен).
Если нужны точные команды — смотреть `tools/stage1/makefiles/*-subdir.mk.tmpl` или прогнать
`make -n all` в `build/stage1/I2C2USB/obj/` (dry-run).

Исторический baseline Этапа 1 (GCC 8.2.0, конфигурация `obj`): Flash 15 368 Б, RAM 10 064 Б;
`I2C2USB.bin` = `808f11ed628c780083f1459de175eded4907280e37984ba114e3ce43cd9a728a`.
Текущие `obj/I2C2USB.bin/.hex` содержат UART RX и имеют [другие хеши](stage5-uart-protocol.md#сборка-и-проверка).

---

## 7. Прошивка прибора (CH582F)

Готовый образ с UART — [I2C2USB.hex](../source/ch583/I2C2USB/obj/I2C2USB.hex). После пересборки в MounRiver Studio 2
используйте свежий `.hex` оттуда же. У скриптовой сборки файл лежит в `<BUILD_ROOT>/I2C2USB/obj/`.

### Через USB-C без программатора

1. Закройте COM-порт в Recorder Next и отсоедините USB. Зажмите **BOOT/B22**, подключите USB, затем отпустите кнопку.
2. В WCHISPTool выберите **Chip Serie: CH58x**, **Chip Model: CH582**, **Dnld Port: USB** и нажмите **Search**.
3. В **Object File1** укажите `I2C2USB.hex` и отметьте эту строку. Не включайте **Clear DataFlash** и не меняйте параметры защиты.
4. Нажмите **Download**. После **Succeed!** переподключите плату без BOOT, затем выберите её COM в Recorder Next.

Программа в поставке MounRiver Studio 2:

```text
C:\MounRiver\MounRiver_Studio2\resources\app\resources\win32\components\WCH\Others\WCHISPTool\default\WCHISPTool_CH57x-59x\WCHISPTool_CH57x-59x.exe
```

Если **Search** не видит плату, повторите вход с BOOT и проверьте USB-кабель на передачу данных.

### Через WCH-LinkE

Подключение по SDI: **TIO = PB14, TCK = PB15, 3V3, GND**. PB14/PB15 не используются DIO или UART.
WCH-Link распознаётся скриптом по `VID_1A86&PID_801x`. В Git Bash из корня проекта:

```bash
hex="$PWD/source/ch583/I2C2USB/obj/I2C2USB.hex"
bash tools/stage1/flash_baseline.sh --check --file "$hex"
bash tools/stage1/flash_baseline.sh --yes --file "$hex"
# Без --yes прошивки нет. По умолчанию лог в build/stage1/flash.log.
```

OpenOCD 0.11.0 и `wch-riscv.cfg` находятся в `…\win32\components\WCH\OpenOCD\OpenOCD\bin`,
драйвер — в `…\win32\others\LinkDrv\WCHLink`. Для сверки считанного образа используйте размер и хеш `.bin`
именно выбранной сборки, не baseline. Полное стирание может сбросить сохранённую конфигурацию I2C.
Прошивать прибор без разрешения пользователя нельзя.

---

## 8. Тесты веб-модулей рекордера (Этапы 3–4)

```bash
# 1) Модульные тесты (Node 24, ESM): парсер, хранилище, формат файла, T1 на 3 млн пар
cd source/ch583/WEB_USB/recorder && node --test test/*.test.js

# 2) Браузерный harness (headless Chrome): те же модули в браузере + Worker + реальный захват
bash tools/stage3/browser_selftest.sh                 # все страницы, отчёт в build/stage3-selftest-result.txt
bash tools/stage3/browser_selftest.sh selftest-view.htm   # только просмотр (LOD, метрики, FPS)

# 3) Ручной запуск страницы-рекордера (Web Serial требует https:// или localhost)
node tools/stage3/serve.mjs          # http://localhost:8765/recorder/recorder.htm
node tools/stage3/serve.mjs . 8766   # если нужно отдавать корень репозитория (фикстуры /docs/...)
```

Грабли, проверенные на практике:

* **`node --test test/` не работает** (Node 24 пытается загрузить каталог как модуль) — нужен шаблон
  `test/*.test.js`;
* **`pkill` в этом окружении отсутствует** — фоновые процессы (сервер) останавливать через
  `kill <pid>` или PowerShell (`Get-NetTCPConnection -LocalPort … | Stop-Process`);
* **headless Chrome и таймеры:** при `--virtual-time-budget` таймеры «перематываются» мгновенно, поэтому
  нельзя ждать асинхронные ответы Worker/`fetch` через `setTimeout`, а `--dump-dom` снимает DOM слишком
  рано. Поэтому harness собирает результаты через `POST /__result` на статический сервер;
* **ESM в браузере и в Node:** каталог `recorder/` содержит `package.json` с `"type": "module"`
  (нужен только Node; браузеру он не мешает). Расширения модулей — `.js`, MIME отдаёт сервер;
* **Chrome с одним профилем не запускается дважды** — для параллельных прогонов использовать
  разные `--user-data-dir`;
* **измерение времени в headless:** с `--virtual-time-budget` часы «замораживаются» на время
  синхронной работы, поэтому FPS/мс в отчёте harness считаются без виртуального времени
  (обычный запуск с таймаутом и `POST /__result`), а в самом `selftest.htm` такие замеры помечены.

---

## 9. Прочее окружение (для измерений, не для сборки)

* Python 3.13 + pyserial 3.5 доступны (`python -c "import serial"`), поэтому скрипты измерений
  (`tools/stage1/measure_pairs.py`) запускаются без установки зависимостей.
* Node.js 24 доступен (пригодится для `node --test` на Этапе 3), но модуль `serialport` не установлен.
* Прибор (CH582F+INA228) определяется как `USB-SERIAL CH9340` (`VID_1A86/PID_8040`,
  `BusReportedDeviceDesc = CH58x`); в сессии Этапа 1 — `COM102`. Номер порта может меняться.
* Прошивка прибора **не должна меняться** без разрешения пользователя: измерения Этапа 1 выполнены
  штатными командами (0x00/0x01/0x03/0x10/0x18) без перепрошивки.
