# ObudAI

Két folyamat: egy HTTP API, és egy Discord-bot, ami ugyanazt az API-t hívja. A bot Discordon Astraként beszél, a ping továbbra is `@ObudAI`.

A modellválasztás a szerveren történik. Egy promptot először a kis Flash modell néz meg, és csak utána megy a feladat a megfelelő modellhez. Ha a Flash nem válaszol használható döntéssel, a csatolmány, a kódolás és a hossz alapján dől el.

| Feladat | Modell |
| --- | --- |
| Rövid beszélgetés | `Qwen3.8-Flash-Next` |
| Közepes magyarázat | `qwen3.5:9b` |
| Kód, megoldandó feladat | `qwen3.5:9b` terv, utána `qwen38udq8xl`. Időkorlátnál `qwen38udq4xl` |
| Kép | `qwen3-vl:8b` |
| Kép és megoldás | a látó modell kiolvassa, a `qwen38udq8xl` megírja |
| Hosszú szöveg | `gpt-oss:120b`, időkorlátnál a `qwen3.5:9b` |

`model: "obudai"` vagy üres mező ezt a döntést kéri. Egy konkrét modellazonosító úgy megy tovább, ahogy küldted.

## Indítás

```
npm install
npm run dev
```

A `dev` az API-t és a botot is elindítja, és fájlváltáskor újraindítja. Külön is mehetnek: `npm run api`, `npm run bot`. A `npm start` ugyanez a kettő, újraindítás nélkül. A `npm test` a router döntéseit nézi, modellhívás nélkül.

Az API alapból a `http://127.0.0.1:8787` címen figyel. A botnak futnia kell az API-nak, mielőtt tagelsz.

## Környezet

A titkok a `.env` fájlban maradnak. Ez a minta, érték nélkül:

```
GENAI_API_KEY=
GENAI_MODEL=Qwen3.8-Flash-Next
GENAI_MID_MODEL=qwen3.5:9b
GENAI_VISION_MODEL=qwen3-vl:8b
GENAI_CODE_MODEL=qwen38udq8xl
GENAI_CODE_FAST_MODEL=qwen38udq4xl
GENAI_REASONING_MODEL=gpt-oss:120b

API_HOST=127.0.0.1
API_PORT=8787
API_URL=http://127.0.0.1:8787
OBUDAI_API_KEY=

DISCORD_TOKEN=
DISCORD_CLIENT_ID=
DISCORD_GUILD_ID=

MYSQL_HOST=
MYSQL_PORT=3306
MYSQL_USER=
MYSQL_PASSWORD=
MYSQL_DATABASE=
```

A `GENAI_API_KEY` az egyetem GenAI platformjának kulcsa (`https://genai.uni-obuda.hu/api`). Csak a szerver használja.

Az `OBUDAI_API_KEY` az API admin kulcsa. Loopbacken, ha üres, a helyi hívás kulcs nélkül megy, így a bot is. Más címre (`API_HOST`) csak akkor indul a szerver, ha ez a kulcs megvan. `POST /v1/keys` ezzel a kulccsal hoz létre hívókulcsot: a titkot egyszer adja vissza, MySQL-ben a hashét tárolja. Kulcsonként percenként 60 kérés, utána 429 és `Retry-After`.

A `DISCORD_CLIENT_ID` elhagyható, a bot a tokenből kérdezi le. A `DISCORD_GUILD_ID` opcionális: ha megvan, a slash parancsok azonnal megjelennek azon a szerveren. Üresen a regisztráció globális, és eltarthat egy óráig.

A MySQL a kari oldalak, a fájlszöveg és a csatorna emlékezetének gyorsítótára. Nélküle a bot memória nélkül fut. A jelszó csak a `.env`-ben legyen. Ha `&` vagy `#` van benne, tedd idézőjelbe.

## Discord

1. A [Discord Developer Portal](https://discord.com/developers/applications)on hozz létre egy alkalmazást, és adj hozzá botot.
2. A Bot oldalon kapcsold be a **Message Content Intent**et.
3. Másold a tokent a `.env`-be.
4. Hívd meg a botot. A `CLIENT_ID` helyére az alkalmazás azonosítója kerül:

https://discord.com/oauth2/authorize?client_id=CLIENT_ID&permissions=2147601408&scope=bot%20applications.commands

Jogosultságok: csatornák látása, üzenetküldés, előzmény olvasása, embed, fájl csatolása, alkalmazásparancsok.

Astrának sötét embedjei vannak. A `$...$` és `$$...$$` képletek képként mennek ki. A válasz a tagelés szövegéből indul, a felette lévő üzeneteket és fájlokat csak akkor húzza be, ha a kérdés kéri, vagy ha nincs külön kérdés. Kari kérdésnél az [amk.uni-obuda.hu](https://amk.uni-obuda.hu/) oldalról válaszol, linkkel.

- `/help` és `/commands` ugyanaz a lista
- `/elemezd` egy csatolt képet vagy dokumentumot néz. A `kerdes` opcionális. PDF, DOCX, XLSX, PPTX, TXT, MD, CSV és kód megy.
- `/hirek` az Alba Regia Kar friss hírei
- `@ObudAI` és egy kérdés

Nehéz feladatnál fix szöveg jön, hogy nekiállt, és egy nehéz munka fut egyszerre. A rövid ping közben is választ kap.

## API

Minden válaszon van `X-Request-Id`. A hiba alakja `{ "error": { "message", "type", "code" } }`. A `stream: true` 400-at ad.

Döntés, nehéz modell nélkül:

```
curl http://127.0.0.1:8787/v1/route ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"obudai\",\"messages\":[{\"role\":\"user\",\"content\":\"írj egy python függvényt\"}]}"
```

A válaszban `task`, `model`, `lane`, `fallback` és `reason` van.

Kész válasz:

```
curl http://127.0.0.1:8787/v1/chat/completions ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"obudai\",\"messages\":[{\"role\":\"user\",\"content\":\"szia\"}]}"
```

A szöveg a `choices[0].message.content` mezőben van, a `model` az, amelyik tényleg válaszolt. Kép OpenAI `image_url` részként megy, dokumentum `file` részként: `{ "name", "mime", "data" }`, a `data` base64. A hívás megvárja a választ. Nehéz feladatból egy fut, a következő kivárja, a harmadik 429.

A modelllista: `GET /v1/models`. Az első azonosító az `obudai`, utána a hat modell.

A régi `POST /v1/answer` még megy: `prompt`, opcionális `context` és `files` (`name`, `mime`, `base64`). Ugyanaz a router dönt.

A `GET /v1/news` a kari híreket adja, ezt használja a `/hirek`.
