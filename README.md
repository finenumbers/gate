# Gate

Веб-сервис **только для чтения**: мониторинг и статистика уже установленных серверов **AmneziaVPN / AmneziaWG 3.1**.

Репозиторий: [github.com/finenumbers/gate](https://github.com/finenumbers/gate).

Управление VPN остаётся в штатном приложении AmneziaVPN. Gate не ставит протокол, не стартует контейнеры и не пишет в `clientsTable` / `awg0.conf`.

## Что делает

- Подключается по SSH к Linux-серверу (Debian/Ubuntu), где уже работает запущенный контейнер `amnezia-awg2` (Gate никогда не запускает его сам)
- На том же Docker-хосте читает уже запущенный `amnezia-awg2` без SSH: служебный контейнер `finenumbers-gate-docker-agent` смотрит только этот контейнер и только скрипт чтения `awg show`
- Читает несекретные селекторы `awg show all` и файл `/opt/amnezia/awg/clientsTable`
- Хранит историю трафика и журнал присутствия в своей PostgreSQL
- Показывает имена пиров из `clientsTable` на VPN
- Периодически меряет задержку до каждого хоста по ICMP (если доступен) и проверяет блокировки ТСПУ на [cheburcheck.ru](https://cheburcheck.ru)

## Образы GHCR

Публикуются при создании стабильного **GitHub Release** (на актуальном `main`, с тегами `:vX.Y.Z` и `:latest`, `linux/amd64`) или вручную через `workflow_dispatch`:

- [`ghcr.io/finenumbers/gate:latest`](https://github.com/finenumbers/gate/pkgs/container/gate)
- [`ghcr.io/finenumbers/gate-poller:latest`](https://github.com/finenumbers/gate/pkgs/container/gate-poller)
- [`ghcr.io/finenumbers/gate-migrate:latest`](https://github.com/finenumbers/gate/pkgs/container/gate-migrate)
- [`ghcr.io/finenumbers/gate-docker-agent:latest`](https://github.com/finenumbers/gate/pkgs/container/gate-docker-agent)
- [`ghcr.io/finenumbers/gate-awg:latest`](https://github.com/finenumbers/gate/pkgs/container/gate-awg)

После первой публикации в GitHub Packages выставьте у всех пакетов visibility **Public** — иначе Portainer не сможет тянуть образы без логина.

## Локальный запуск (Docker)

Сборка из исходников, без GHCR:

```bash
./scripts/generate-dev-env.sh
docker compose up -d --build
```

Откройте http://localhost:8088 → `/setup` → создайте администратора.

В интерфейсе не будет демо-данных: пока не подключён реальный сервер Amnezia, экраны пустые.

## Продакшен (Portainer + NPM)

Только **Docker standalone / Compose**, не Swarm. NPM уже установлен, его сеть называется `proxy`. Стек: [`deploy/portainer.stack.yml`](deploy/portainer.stack.yml).

1. Дождитесь публикации `:latest` в GHCR и сделайте пакеты Public.
2. Portainer → Stacks → Add stack → **Repository**
   - URL: `https://github.com/finenumbers/gate`
   - Compose path: `deploy/portainer.stack.yml`
   - Branch: `main`
3. Задайте переменные окружения стека (см. таблицу ниже). Без `GATE_DOCKER_AGENT_TOKEN` или `GATE_AWG_TOKEN` стек не стартует: служебные API закрыты, если токена нет (`GATE_AWG_TOKEN` нужен до Pull and redeploy).
4. Включите **GitOps updates → Webhook** и **Re-pull image**, скопируйте URL вебхука и добавьте его в секрет репозитория GitHub `PORTAINER_WEBHOOK_URL` (Settings → Secrets and variables → Actions). После этого каждый новый стабильный GitHub Release автоматически соберёт все 5 образов и обновит стек в Portainer.
5. Настройте NPM по инструкции ниже.

Редеплой вручную: Pull and redeploy + Re-pull image (или автоматический по `PORTAINER_WEBHOOK_URL` при публикации релиза).

Postgres в проде не публикуется на хост.

### Переменные окружения и требования хоста

| Переменная | Обязательна | Назначение |
|---|---|---|
| `POSTGRES_PASSWORD` | да | Пароль PostgreSQL стека |
| `APP_URL` | да | Публичный HTTPS-адрес **без** `/` на конце (также задаёт `BETTER_AUTH_URL`) |
| `BETTER_AUTH_SECRET` | да | Секрет сессий Better Auth (`openssl rand -base64 32`) |
| `APP_ENCRYPTION_KEY` | да | Ключ шифрования SSH-доступов и конфига AWG в БД (ровно 32 байта в base64: `openssl rand -base64 32`) |
| `GATE_DOCKER_AGENT_TOKEN` | да | Отдельный Bearer-токен для `finenumbers-gate-docker-agent` (`openssl rand -base64 32`) |
| `GATE_AWG_TOKEN` | да | Отдельный Bearer-токен для `finenumbers-gate-awg` (`openssl rand -base64 32`) |
| `GEOIP_API_URL`, `GEOIP_API_KEY` | нет | Геолокация endpoint (`X-API-Key`). На том же хосте: `GEOIP_API_URL=http://geoip_api:3000` (`poller` подключён к сети `proxy`). Пустые отключают lookup, опрос не падает |
| `GATE_CHEBURCHECK_TOKEN` | нет | API-токен для сканеров [cheburcheck.ru](https://cheburcheck.ru/kb/api#authorization) |
| `GATE_BLOCK_CHECK` | нет | Поставьте `0`, чтобы отключить проверки ТСПУ |
| `GATE_RUN_POLLER` | нет | В проде встроенный поллер в `app` выключен; `1` нужен только для аварийного отката на in-process poller |

Требования хоста: `/dev/net/tun` и поддержка `net.ipv4.conf.{all,default}.rp_filter=2` для контейнера `awg`; `cap_add: NET_RAW` для ICMP в `poller` (уже прописано в compose/стеке).

## Настройка Nginx Proxy Manager

NPM в этот стек **не входит**: используется уже работающий экземпляр в Docker-сети `proxy`. Контейнер `finenumbers-gate-app` сам подключается к этой сети, поэтому NPM резолвит его по имени `finenumbers-gate-app`.

### Что должно быть готово

- Стек Gate уже запущен в Portainer (контейнер `finenumbers-gate-app` в статусе running).
- NPM крутится на **том же Docker Engine**, в сети `proxy`.
- DNS-имя (например `stat.example.com`) указывает на IP хоста NPM.

Проверка сети:

```bash
docker network inspect proxy --format '{{range .Containers}}{{.Name}} {{end}}'
```

В списке должны быть контейнер NPM и `finenumbers-gate-app`. Если `finenumbers-gate-app` нет — стек не поднялся или подключён к другой сети.

### Proxy Host

В NPM: **Hosts → Proxy Hosts → Add Proxy Host**.

**Details**

| Поле | Значение |
|---|---|
| Domain Names | то же имя, что в `APP_URL`, без `https://` и без `/` |
| Scheme | `http` |
| Forward Hostname / IP | `finenumbers-gate-app` |
| Forward Port | `8088` |
| Cache Assets | выкл. |
| Block Common Exploits | по желанию |
| Websockets Support | **вкл.** |
| Access List | не обязателен |

Не указывайте `https` и не ставьте IP хоста: приложение слушает только внутри Docker, порт на хост не публикуется.

**SSL**

| Поле | Значение |
|---|---|
| SSL Certificate | Request a new SSL Certificate (Let's Encrypt) или свой сертификат |
| Force SSL | **вкл.** |
| HTTP/2 Support | вкл. |
| HSTS Enabled | по желанию |

Сохраните. Откройте `https://ваш-домен` — должен открыться `/setup` (первый запуск) или `/login`.

### Согласовать `APP_URL`

В переменных стека Portainer `APP_URL` должен **точно** совпадать с адресом в браузере:

```text
APP_URL=https://stat.example.com
```

Без `/` на конце, только `https`. Иначе Better Auth сломает редиректы и cookies после логина. После смены `APP_URL` пересоздайте стек (Update / Pull and redeploy).

### Типичные ошибки

- **502 Bad Gateway** — `finenumbers-gate-app` ещё не готов, не в сети `proxy`, или указан не тот hostname/порт. Нужны именно `finenumbers-gate-app` и `8088`.
- **Страница логина зацикливается** — `APP_URL` не совпадает с доменом Proxy Host или Force SSL выключен при заходе по HTTPS.
- **NPM не резолвит `finenumbers-gate-app`** — разные Docker Engine или сеть не `proxy`.

## Amnezia на этом же хосте

В форме «Подключить сервер» выберите **На этом хосте**. SSH-логин не нужен. Публичный адрес в поле нужен для ping и проверки блокировки на cheburcheck. Сама статистика VPN читается из контейнера `amnezia-awg2` через `finenumbers-gate-docker-agent`.

Агент держит Docker socket и не публикует порт наружу. Он не входит в сеть NPM `proxy`. Разрешено только чтение уже запущенного `amnezia-awg2`. Ping публичного адреса этого же сервера из контейнера Gate часто не возвращается — бейдж «Сервер недоступен» при этом не мешает опросу VPN.

## Задержка до серверов

У названия сервера на странице узла три независимых слота. Опрос VPN (SSH): метка протокола (`AmneziaWG 3.1`) или на том же месте **«Ошибка опроса»**. ICMP в том же цикле шлёт три echo подряд на резолвленный IP и сохраняет наименьшую ответившую задержку. Для узла «через AWG» эти три echo выполняет `finenumbers-gate-awg` уже после подготовки маршрута и вне очереди туннеля. Молчат все три — **«Сервер недоступен»**, даже если SSH-опрос успешен. Нет бинаря `ping` или права на raw socket — пробы отключаются до рестарта и последнее значение не затирается. Обрыв запроса к `finenumbers-gate-awg` тоже не затирает последнюю задержку: пустое значение пишется, только когда три echo реально промолчали. Отдельный TCP connect на `:22` и история задержки не ведутся.

Третий слот — ограничение хоста в ТСПУ / реестре по [cheburcheck.ru](https://cheburcheck.ru). `finenumbers-gate-poller` проверяет публичный hostname или IP: каждый адрес снова через 3 минуты, между стартами проб пауза 15 секунд. Приватные, CGNAT и localhost адреса не уходят; такой адрес один раз пишется в лог и в таблице остаётся «—». Пока вердикта нет, пилюля скрыта; дальше **«Не ограничен»** или **«Заблокирован»**. Клик только открывает разбор на cheburcheck и в базу ничего не пишет. Дата проверки старше 30 минут приглушается, цвет пилюли остаётся цветом последнего вердикта. Этот вердикт не затирается, если cheburcheck недоступен или не пускает сканеры.

Сканеры требуют API-токен `GATE_CHEBURCHECK_TOKEN` у `finenumbers-gate-poller` и у `finenumbers-gate-app`: второе нужно, если poller поднимают откатом `GATE_RUN_POLLER=1`. Токен берут по [документации Cheburcheck](https://cheburcheck.ru/kb/api#authorization) и кладут в окружение, не в репозиторий. Нулевого баланса кредитов достаточно. Положительный баланс списывает один кредит на каждый запрос сканеров, включая ответ из кеша. Без токена poller пишет одну строку и оставляет прошлый вердикт. После выкладки в логе poller должна появиться строка `verdict=`; `probe-unauthorized` значит, что токен не принят. Отключить проверку: `GATE_BLOCK_CHECK=0`. Нужен исходящий TCP/443 с poller.

На главном экране серверы показаны таблицей. Имя открывает страницу узла. Ячейка «Блокировка ТСПУ» целиком открывает разбор на cheburcheck в новой вкладке; дробь стоит снаружи плашки. В столбце задержки вместо длинной подписи пишется **«Недоступен»**. Строка таблицы не красится.

ICMP **не обязателен** для опроса VPN. В Docker нужен `cap_add: NET_RAW` у `finenumbers-gate-poller` (уже в compose/стеке). Если бинаря `ping` нет или нет права на raw socket, пробы отключаются до рестарта poller и последнее сохранённое значение не затирается. Если облако режет ICMP, бейдж будет красным, опрос VPN продолжается. Проверка:

```bash
docker exec finenumbers-gate-poller ping -c 1 <host>
```

## Клиент AmneziaWG

В сайдбаре раздел **AmneziaWG**. Туда загружается один `.conf` клиента из приложения AmneziaVPN (замена и отключение там же). Индикатор зелёный, пока рукопожатие свежее: это связь с VPN-сервером, не доступность узла.

Туннель не становится выходом контейнеров в интернет. `AllowedIPs = 0.0.0.0/0` из файла не превращается в default route. SSH и ICMP идут через него только у узла, у которого в адресе выбран **Через AmneziaWG**. Перед сохранением Gate проверяет, что этот хост достижим выбранным путём. Если туннель при этом направил бы весь трафик в VPN или подменил DNS, конфиг не применяется.

`finenumbers-gate-awg` не публикует порт и не входит в сеть NPM. Останов этого контейнера не останавливает опрос узлов, которые ходят напрямую.

## Статусы пиров и хранение данных

### Статусы пиров

- **онлайн** — последнее рукопожатие было не больше 180 секунд назад и за последний 15-секундный опрос прошло больше 4 КБ трафика.
- **онлайн · сессия** — рукопожатие свежее (≤ 180 с), но трафик за опрос в пределах служебного keepalive (≤ 4 КБ).
- **офлайн** — рукопожатие старше 180 секунд.
- **данные устарели** — последний успешный опрос сервера был больше 120 секунд назад.

### Хранение данных и очистка БД

База не растёт бесконечно — `finenumbers-gate-poller` раз в час автоматически очищает старые записи, а `finenumbers-gate-migrate` при каждом обновлении дополнительно чистит сырые сэмплы и запускает `VACUUM (ANALYZE)`:

- **Сырые 15-секундные сэмплы** (`peer_sample`, `server_sample`) — 48 часов (графики `30m` и `24h`).
- **Журнал присутствия и кэш GeoIP** (`peer_presence_event`, `ip_geo_cache`) — 30 дней.
- **Журнал аудита** (`audit_event`) — 90 дней.
- **Почасовые итоги трафика** (`peer_hourly_sample`) — 365 дней по умолчанию (окно `30d` и история сервера сохраняются даже после удаления пира в VPN).
- **Истёкшие сессии** (`session`, `verification`) — удаляются ежечасно.

## Безопасность и доступ

- **Только чтение VPN:** разрешены только шаблонные команды `docker ps/inspect`, `docker exec … awg show all <selector>` и `cat /opt/amnezia/awg/clientsTable`. Запрещены `dump`, `private-key`, `header-protection-key`, `awg0.conf`, любые `docker restart/run/stop` и запись в VPN.
- **Один администратор:** после создания учётной записи на `/setup` регистрация навсегда закрывается (проверяется и в приложении, и уникальным индексом в PostgreSQL).
- **Шифрование секретов:** SSH-доступы и `.conf` клиента AmneziaWG хранятся в БД в зашифрованном виде (`APP_ENCRYPTION_KEY`). Не теряйте и не меняйте этот ключ без необходимости — после его смены сохранённые доступы и конфиг AWG перестанут расшифровываться и их придётся ввести заново.
- **SSH-проверки:** Gate запоминает отпечаток ключа хоста при первом подключении (TOFU) и отклоняет подключение при его изменении (после переустановки VPN-сервера пересохраните его доступ в настройках узла). Для не-root SSH-пользователя требуется passwordless `sudo -n docker` — пароль в `sudo` Gate никогда не передаёт.

## Стек

Next.js · PostgreSQL · Prisma · Better Auth · SSH (ssh2) · Docker
