# Zvoní Ježíšek!

Bezplatné anonymní dálkové ovládání vánočního zvonečku. Počítač u stromečku a mobil mohou být v různých sítích. Na obou stačí moderní prohlížeč.

## Použití

1. Na zařízení u stromečku otevřít web a kliknout na **Připravit zvoneček**.
2. Vybrat výchozí zvuk nebo vlastní MP3/WAV, ověřit hlasitost tlačítkem **Zkusit zvonek**.
3. Na mobilu naskenovat QR kód. Ověřit, že ovladač hlásí připojení k počítači.
4. Zazvonit hned nebo s odpočtem. STOP zruší odpočet i přehrávání.
5. Po skončení kliknout na **Ukončit relaci**.

Odpočet běží na serveru. Zvuk přehrává otevřená stránka na počítači, nikoli server. Počítač musí zůstat vzhůru, stránka otevřená a zvuk povolený. Wake Lock je doplňková ochrana, ne záruka proti uspání. Vlastní soubor zůstává v prohlížeči; na server se neposílá. Před použitím vždy otestujte okamžité zazvonění, odpočet se zamčeným mobilem a STOP. Při výpadku internetu není zvonění ani STOP zaručeno.

## Místní vývoj

### Docker

```bash
cp .env.example .env
docker compose up -d --build
```

Otevřít `http://localhost:8787/`. Výchozí bind je bezpečně na loopbacku. Pro test dvou ovladačů lze otevřít odkaz ze stránky přijímače ve druhém prohlížeči. Pro test skutečným mobilem použít vhodnou lokální síťovou konfiguraci nebo HTTPS nasazení; loopback není z mobilu dostupný.

### Bez Dockeru

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt
uvicorn app:app --host 127.0.0.1 --port 8787
```

Testy:

```bash
python -m unittest discover -s tests -v
node --check public/app.js
```

Integrační test klientské logiky a běžícího API (v druhém terminálu,
simulované DOM a zvukové API, nikoli skutečný prohlížeč):

```bash
node tests/test-ui.mjs http://127.0.0.1:8787
```

## Nasazení na VPS

Do samostatné složky naklonovat tento repozitář a vytvořit `.env` podle vzoru:

```dotenv
PUBLIC_BASE_URL=https://zvonijezisek.cz
APP_PORT=8787
MAX_ROOMS=300
CREATE_BURST=120
```

```bash
docker compose up -d --build
docker compose ps
curl -f http://127.0.0.1:8787/health
```

Nastavit DNS domény na VPS a doplnit samostatný HTTPS virtual host do existujícího reverse proxy. Vzor pro Nginx běžící na hostiteli je v `deploy/nginx.conf.example`. Nejdříve ověřit dostupnost portu a stávající proxy; neměnit Django kontejner ani přebírat jeho porty/doménu.

Pro aktualizaci:

```bash
git pull --ff-only
docker compose up -d --build
```

SQLite soubor je v samostatném pojmenovaném volume `rooms`. Zrušení volume smaže pouze dočasné relace této aplikace. Kontejner nemá vystavený port přímo do internetu, přístup je přes HTTPS reverse proxy. Pokud reverse proxy běží v kontejneru, upstream a Compose síť se musí přizpůsobit topologii serveru.

## Architektura a limity

- Python 3.12 / FastAPI / Uvicorn, SQLite ve WAL režimu, čisté HTML/CSS/JavaScript.
- Dvojice nezávislých náhodných tokenů pro počítač a mobil; v DB jsou pouze jejich SHA-256 otisky.
- Párování je v URL fragmentu, API používá autorizační hlavičku. Odkaz na ovladač sdílejte pouze v rodině.
- Relace má pevnou životnost čtyři hodiny, po ukončení je odstraněna. Expirované relace jsou nepřístupné a uklízí se při založení dalších.
- Stav aktualizovaný krátkým pollingem; běžná reakce závisí na síti a intervalech. Pokud je příkaz starší než pět sekund po plánovaném zazvonění a dosud nebyl proveden, nehraje se opožděně.
- Kontrola připojení přijímače, limit aktivních relací a omezení četnosti zakládání relací. Bez cookies a analytiky. Aplikační přístupové logy jsou v Dockeru vypnuté; provozovatel reverse proxy může mít vlastní přístupové logy.
- V produkci je nutné HTTPS, omezení velikosti požadavku a kapacitu VPS ověřit zátěžovým testem. Výchozí limit 300 je ochranný strop, nikoli naměřená kapacita.
- Při proxy může být limit nových relací společný pro její IP; ladění důvěryhodných proxy adres a limitů se provede při nasazení.
- Bez účtů, bez nahrávání souborů na server. Výchozí WAV je původní syntetický zvuk, lze znovu vygenerovat skriptem `generate_bell.py`.

## Stav

První verze připravená k místnímu a následnému produkčnímu testu. Licence zdrojového kódu zatím nebyla stanovena.
