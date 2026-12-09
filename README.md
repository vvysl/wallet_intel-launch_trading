# Wallet Intel

Личный бот для Solana: оценка кошельков + поиск новых токенов на запуске.
Концепция и решения: [docs/IDEA.md](docs/IDEA.md).

## Фаза 1 — наблюдатель
- Новые токены: события создания pump.fun из блокчейна (основной источник) + PumpPortal `subscribeNewToken`
  (бесплатно; ловит запуски, пропущенные при обрывах, и токены bonk). PumpPortal один видит лишь ~20% запусков.
- Сделки: напрямую из блокчейна — `logsSubscribe` на программу pump.fun через websocket узла Solana
  (по умолчанию публичный `api.mainnet-beta.solana.com`, бесплатно). Разбор событий: `src/ingest/pumpfun-logs.ts`.
- Слежка за токеном: первые 30 мин, дальше пока по нему идут сделки, максимум 6 ч (`TRACK_*` в `.env`).
- Хранение: сделки старше 30 дней удаляются, итоги позиций переносятся в `archived_positions`,
  поэтому оценки кошельков сохраняются (`RETENTION_DAYS`).
- Трафик: ~40–65 ГБ/сутки (весь поток pump.fun), на диск — ~0.4–0.6 ГБ/сутки.

```bash
npm install
cp .env.example .env
npm run watch      # запустить наблюдателя
npm run stats      # посмотреть, что накопилось
```

Нужен Node.js 22.5+ (используется встроенный node:sqlite). Запуск на Windows: [docs/WINDOWS.md](docs/WINDOWS.md).

## Фаза 2 — оценка кошельков и риск токенов
```bash
npm run score      # пересчитать и показать топ кошельков + риск свежих токенов
```
Наблюдатель (`npm run watch`) пересчитывает оценки сам каждые 5 минут.

- Правила и пороги: `src/analytics/wallets.ts` (`WALLET_RULES`), `src/analytics/tokens.ts` (`TOKEN_RULES`)
- Метки кошельков: `smart`, `bot` (заходит в ≥15% всех токенов), `sniper`, `creator` (серийный дев), `trader`, `new` (<3 токенов)
- Флаги токена: `dev_dumped`, `dev_extra_supply`, `serial_dev`, `sniped`, `concentrated`, `dev_big_buy`
- Ограничение: PnL считается только по сделкам первых `TRACK_MINUTES` минут жизни токена,
  открытые позиции оцениваются по последней увиденной цене

## Фаза 3 — проверка копирования
```bash
npm run backtest   # копируем «хорошие» кошельки с задержкой 0–10 с, с комиссиями
```
