# ObudAI

Két folyamat: egy HTTP API, és egy Discord-bot, ami ugyanazt az API-t hívja. A bot Discordon Astraként beszél, a ping továbbra is `@ObudAI`.

A modellválasztás a szerveren történik. Egy promptot először a kis Flash modell néz meg, és csak utána megy a feladat a megfelelő modellhez. Ha a Flash nem válaszol használható döntéssel, a csatolmány, a kódolás és a hossz alapján dől el.

| Feladat | Modell |
| --- | --- |
| Rövid beszélgetés | `Qwen3.8-Flash-Next` |
| Közepes magyarázat | `qwen3.5:9b` |
| Kód, megoldandó feladat | `qwen38udq8xl`, mellette a `qwen3.5:9b` vázlata. Időkorlátnál `qwen38udq4xl` |
| Kép | `qwen3-vl:8b` |
| Kép és megoldás | a látó modell kiolvassa, a `qwen38udq8xl` megírja |
| Hosszú szöveg | `gpt-oss:120b`, időkorlátnál a `qwen3.5:9b` |

A fájlok kiolvasása után a döntés még változhat: a szkennelt PDF a látó modellhez megy, és a tényleges szöveghossz dönt a közepes és a nagy modell között. A válasz `model` mezője azt mondja, amelyik tényleg válaszolt.

`model: "obudai"` vagy üres mező ezt a döntést kéri. Egy konkrét modellazonosító úgy megy tovább, ahogy küldted.

## Indítás

Node.js 20.9 vagy újabb kell.

```
npm install
npm run dev
```

A `dev` az API-t és a botot is elindítja, és fájlváltáskor újraindítja. Külön is mehetnek: `npm run api`, `npm run bot`. A `npm start` ugyanez a kettő, újraindítás nélkül. A `npm test` az API-t, a routert, a fájlolvasást és a bot parancsait nézi egy helyi álmodellel, hálózat és kulcs nélkül.

Az API alapból a `http://127.0.0.1:8787` címen figyel. A botnak futnia kell az API-nak, mielőtt tagelsz.

## Környezet

A titkok a `.env` fájlban maradnak. A minta a `.env.example`: másold `.env` néven, és töltsd ki.

A `GENAI_API_KEY` az egyetem GenAI platformjának kulcsa (`https://genai.uni-obuda.hu/api`). Csak a szerver használja.

Az `OBUDAI_API_KEY` az API admin kulcsa. Loopbacken, ha üres, a helyi hívás kulcs nélkül megy, így a bot is. Más címre (`API_HOST`) csak akkor indul a szerver, ha ez a kulcs megvan. `POST /v1/keys` ezzel a kulccsal hoz létre hívókulcsot: a titkot egyszer adja vissza, MySQL-ben a hashét tárolja. Kulcsonként percenként 60 kérés, utána 429 és `Retry-After`.

A `DISCORD_CLIENT_ID` elhagyható, a bot a tokenből kérdezi le. A `DISCORD_GUILD_ID` opcionális: ha megvan, a slash parancsok azonnal megjelennek azon a szerveren. Üresen a regisztráció globális, és eltarthat egy óráig.

A MySQL a kari oldalak, a fájlszöveg és a csatorna emlékezetének gyorsítótára. Nélküle a bot memória nélkül fut. Ha induláskor nem érhető el, percenként újrapróbálja. A jelszó csak a `.env`-ben legyen. Ha `&` vagy `#` van benne, tedd idézőjelbe.

## Discord

1. A [Discord Developer Portal](https://discord.com/developers/applications)on hozz létre egy alkalmazást, és adj hozzá botot.
2. A Bot oldalon kapcsold be a **Message Content Intent**et.
3. Másold a tokent a `.env`-be.
4. Hívd meg a botot. A `CLIENT_ID` helyére az alkalmazás azonosítója kerül:

https://discord.com/oauth2/authorize?client_id=CLIENT_ID&permissions=277361314880&scope=bot%20applications.commands

Jogosultságok: csatornák látása, üzenetküldés csatornában és szálban, előzmény olvasása, embed, fájl csatolása, reakció, külső emoji, alkalmazásparancsok, saját becenév, rangok kezelése. Az utóbbi a `/reactionrole` miatt kell, és Astra rangja legyen a kiosztott rang felett.

Astrának sötét embedjei vannak. A `$$...$$` képletek képként mennek ki, a mondaton belüli egyszerű `$...$` képletek szövegként. A válasz a tagelés szövegéből indul, mellette látja az utolsó négy üzenetet, és azt az üzenetet a fájljaival együtt, amire válaszoltál. A régebbi üzeneteket és a feljebb lévő fájlokat csak akkor húzza be, ha a kérdés kéri, vagy ha nincs külön kérdés. Egy `@everyone` nem számít tagelésnek. Kari kérdésnél az [amk.uni-obuda.hu](https://amk.uni-obuda.hu/) oldalról válaszol, linkkel.

- `/help` és `/commands` ugyanaz a lista
- `/elemezd` egy csatolt képet vagy dokumentumot néz. A `kerdes` opcionális. PDF, DOCX, XLSX, PPTX, TXT, MD, CSV és kód megy.
- `/hirek` az Alba Regia Kar friss hírei
- `/reactionrole add` és `/reactionrole remove` rangot köt egy reakcióhoz. Mindenki csak a saját rangja alatti rangot oszthat ki vele.
- `/embed` embedet küld egy csatornára: leírás, cím, szín, kép
- `/mondd` kiírja a szöveget egy csatornára
- `@ObudAI` és egy kérdés

Nehéz feladatnál fix szöveg jön, hogy nekiállt, és egy nehéz munka fut egyszerre. A rövid ping közben is választ kap.

## API

Az API a `http://127.0.0.1:8787` címen figyel, ha az `API_PORT` mást nem mond. A bot a route-ot, a chatet és a híreket hívja. Minden válaszon ott a `X-Request-Id`.

A hiba mindig egy objektum:

```json
{ "error": { "message": "Kell egy üzenet vagy egy csatolmány.", "type": "invalid_request_error", "code": "invalid_request" } }
```

Hitelesítés: `Authorization: Bearer` és a token. A token az `OBUDAI_API_KEY`, vagy egy kulcs, amit a `POST /v1/keys` egyszer visszaad. Ha az `OBUDAI_API_KEY` üres, a loopback hívás kulcs nélkül bemegy, így a bot is. Ha a kulcs megvan, a helyi hívás is kéri. Kulcsonként percenként 60 kérés, utána 429, `rate_limit_exceeded`, és `Retry-After`. A kulcs nélküli loopback hívás nincs ebben a keretben.

A `stream: true` 400, `stream_unsupported`. Nehéz feladatból egy fut, a következő megvárja a sorát, a harmadik 429, `queue_full`. A `POST /v1/route` és a `POST /v1/extract` nem foglal nehéz helyet. A hosszú `POST /v1/summarize` és a `POST /v1/chat/completions` igen, ha a router nehéz sávot választ.

A `GET /v1` ugyanezt a listát adja, titok nélkül.

### GET `/health`

A folyamat él-e. Kulcs nélkül is megy.

Kérés: nincs törzs.

Válasz: `{ "ok": true }`.

### GET `/v1`

A nyilvános útvonalak, hogy egy kliens felfedezze őket.

Kérés: nincs törzs.

Válasz: `service` az `ObudAI`, `routes` lista. Minden elem `method`, `path`, `purpose`.

```json
{
  "service": "ObudAI",
  "routes": [
    { "method": "GET", "path": "/health", "purpose": "A folyamat él-e." },
    { "method": "POST", "path": "/v1/chat/completions", "purpose": "Végigvárja a választ." }
  ]
}
```

### GET `/v1/models`

A választható modellek. Az első azonosító az `obudai`, utána a Flash, a közepes, a látó, a két kódoló és a hosszú szöveg modellje.

Kérés: nincs törzs.

Válasz: OpenAI lista, `object` a `list`, `data` elemei `{ "id", "object": "model", "owned_by": "obudai" }`.

### POST `/v1/route`

A Flash megnézi a kérést, és megmondja, hova menne. Nehéz modell nem fut.

Kérés:

```json
{
  "model": "obudai",
  "messages": [
    { "role": "user", "content": "írj egy python függvényt" }
  ]
}
```

Windows cmd:

```
curl http://127.0.0.1:8787/v1/route ^
  -H "Authorization: Bearer KULCS" ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"obudai\",\"messages\":[{\"role\":\"user\",\"content\":\"írj egy python függvényt\"}]}"
```

A `KULCS` az `OBUDAI_API_KEY` vagy egy `POST /v1/keys` kulcs. Loopbacken, üres admin kulccsal, a fejléc elhagyható.

Válasz: `task`, `model`, `lane` (`fast` vagy `heavy`), `fallback`, `reason`, `source` (`inspector`, `signals` vagy `request`). A `steps` a lépések és a modelljük. `model: "obudai"` vagy üres mező a döntést kéri. Egy konkrét modellazonosító úgy megy tovább, ahogy küldted, `source` akkor `request`.

### POST `/v1/chat/completions`

Végigvárja a kész választ. Ugyanaz a router, mint a `/v1/route`.

Kérés:

```json
{
  "model": "obudai",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "Mi van a csatolmányban?" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } },
        { "type": "file", "name": "jegyzet.txt", "mime": "text/plain", "data": "SGVsbG8=" }
      ]
    }
  ]
}
```

A kép OpenAI `image_url` rész, a dokumentum `file` rész: `name`, `mime`, `data` (base64). Egy fájl legfeljebb 25 MB, a teljes kérés 40 MB. Opcionális `channelId` és `author`. Ha van `channelId`, a kör bekerül a csatorna emlékezetébe. `author` nélkül a név `valaki`.

Windows cmd:

```
curl http://127.0.0.1:8787/v1/chat/completions ^
  -H "Authorization: Bearer KULCS" ^
  -H "Content-Type: application/json" ^
  -d "{\"model\":\"obudai\",\"messages\":[{\"role\":\"user\",\"content\":\"szia\"}]}"
```

Válasz: a szöveg a `choices[0].message.content` mezőben van. A `model` az, amelyik tényleg válaszolt. Mellette `task`, `lane`, `reason`, `fallback`, `source`, és ha készült vázlat, `outline`. Az `id`, `object`, `created` és a `finish_reason` az OpenAI alak.

### POST `/v1/answer`

A régi hívás. Ugyanaz a router és ugyanaz a sor, mint a chat.

Kérés:

```json
{
  "prompt": "Miről szól a jegyzet?",
  "context": "Előzmény egy mondatban.",
  "files": [
    { "name": "jegyzet.txt", "mime": "text/plain", "base64": "SGVsbG8=" }
  ]
}
```

A `context` elhagyható. A fájl `name`, `mime`, és `base64` vagy `data`. Képnél a mime `image/`-vel kezdődik.

Válasz: `answer` a szöveg. `model`, `task`, `kind` (ugyanaz, mint a `task`), `lane`, `reason`, `fallback`, `source`, `outline`.

### POST `/v1/extract`

Kiveszi a fájlok szövegét. Modell nem fut, válasz sem készül.

Kérés:

```json
{
  "files": [
    { "name": "jegyzet.txt", "mime": "text/plain", "data": "SGVsbG8gQXN0cmE=" }
  ]
}
```

Ugyanaz a fájlalak, mint a chatnél: `name`, `mime`, `data` vagy `base64`. A méret is ugyanaz, 25 MB fájlonként, 40 MB a kérés. Négynél több fájlból az első négy kerül feldolgozásra, a többi a `notes` mezőbe kerül. Üres `files` lista 400. Ha egy fájl sem olvasható, mert üres vagy nagyobb 25 MB-nál, a válasz szintén 400.

Válasz: `text` a kiolvasott szöveg, fájlnévvel. `files` tömb, elemei `{ "name", "text" }`. `notes` a megjegyzések: kihagyott fájl, ismeretlen típus, vagy kép, amiből szöveg nem készült. PDF, DOCX, XLSX, PPTX, sima szöveg és kód megy. Képből szöveg nem lesz.

### POST `/v1/summarize`

Rövid szöveget modell nélkül ad vissza. A hosszabbat az eddigi router foglalja össze, a kérés modellje `obudai`.

Kérés:

```json
{
  "text": "Hosszú jegyzet, amit össze kell foglalni. A nevek és a számok maradjanak.",
  "instruction": "Három mondatban."
}
```

Az `instruction` elhagyható. Ha a `text` levágva legfeljebb 400 karakter, a `summary` maga a levágott szöveg, modell nem fut, az `instruction` sem. Üres `text` 400.

Válasz: `summary`, `model`, `task`. Rövid szövegnél a `model` és a `task` `null`. Hosszúnál a `model` az, amelyik válaszolt, a `task` a router döntése. Ha a sáv nehéz, ez is a chat sorába áll.

### GET `/v1/memory`

A csatornára elmentett körök. A bot ide ír, ha a chat `channelId`-val ment.

A mezők a queryben mennek, törzs nincs:

```json
{ "channelId": "123456789012345678", "q": "zh", "limit": 8 }
```

Hívás: `GET /v1/memory?channelId=123456789012345678&q=zh&limit=8`

A `channelId` kötelező, hiányában 400. A `q` szavakra szűr. A legfeljebb három karakteres szavak kimaradnak. Ha így nem marad szó, a legutóbbi körök jönnek. A `limit` alapból 8, legfeljebb 20. MySQL nélkül 503, `memory_unavailable`.

Válasz:

```json
{
  "items": [
    { "author": "Anna", "body": "A ZH kedden van." }
  ]
}
```

### GET `/v1/news`

A kari hírek. Ezt hívja a `/hirek`.

Kérés: nincs törzs.

Válasz: `items` a hírek (`title`, `url`, `date`, `text`, `kind`), és `unavailable`, ha a lista üres és a letöltés hibázott.

### POST `/v1/keys`

Új hívókulcs. Csak az `OBUDAI_API_KEY` hívhatja. A titok a válaszban egyszer látszik, MySQL-ben a hash marad. MySQL nélkül 503, `keys_unavailable`.

Kérés:

```json
{ "label": "jegyzet" }
```

Válasz, 201: `id`, `key`, `label`. A `key` `obud_` előtagú. Ezt tedd a következő hívások `Bearer` fejlécébe. A szerver többé nem mutatja meg.
