# Проверки PLCSIM

Скрипты используют установленный пакет `nodes7` для связи с ПЛК через NetToPLCSim. Запускайте их вручную из корневой папки проекта после запуска CPU в режиме RUN и NetToPLCSim.

## Адреса и значения проекта

- `CmdStart`: `DB1.DBX0.0`
- `CmdStop`: `DB1.DBX0.1`
- `MotorState`: `DB1.DBB1`
- STOP: `0`
- STAR: `10`
- DELTA: `30`
- `STAR_TIMER`: `10 с`
- `DELTA_DEADTIME`: `300 мс`
- Длительность командного импульса: `300 мс`

## Проверка «Пуск -> Звезда -> Стоп»

Перед первым запуском или после переноса на другой компьютер выполните `npm --prefix app run diagnose`, чтобы определить адрес NetToPLCSim и сохранить его в `.env.local`.

```powershell
node .\plc-tests\start-stop.js
```

Скрипт требует начальное состояние STOP (`MotorState = 0`) и выключенные команды. Затем он подаёт импульс `CmdStart`, ждёт `MotorState = 10`, подаёт `CmdStop` и проверяет возврат в `MotorState = 0`.

## Проверка «Звезда -> Треугольник -> Стоп»

Таймаут 15 секунд покрывает 10 секунд работы таймера звезды, паузу 300 мс и запас на опрос:

```powershell
npm --prefix app run check:plc
node .\plc-tests\star-delta.js
```

Диагностика сохраняет `MOTOR_STATE_DELTA = 30` и `STAR_DELTA_TIMEOUT_MS = 15000` в `.env.local`. Если проверка не проходит после начала запуска, скрипт подаёт команду STOP для завершения цикла. Параметры подключения, длительность импульса и интервал опроса можно переопределить через `PLC_HOST`, `PLC_PORT`, `PLC_RACK`, `PLC_SLOT`, `PLC_COMMAND_PULSE_MS` и `PLC_POLL_INTERVAL_MS`.
