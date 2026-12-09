# Wallet Intel

Личный бот для Solana: оценка кошельков + поиск новых токенов на запуске.
Концепция и решения: [docs/IDEA.md](docs/IDEA.md).

## Фаза 1 — наблюдатель
Слушает PumpPortal (бесплатный websocket), пишет новые токены и их сделки (первые N минут) в SQLite.

```bash
npm install
cp .env.example .env
npm run watch      # запустить наблюдателя
npm run stats      # посмотреть, что накопилось
```

Нужен Node.js 22.5+ (используется встроенный node:sqlite).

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
