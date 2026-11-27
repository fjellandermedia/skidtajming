# Skidtajming

Webbläsartillägg som **fördröjer FIS liveresultat** (live.fis-ski.com) så att
de inte ligger före tv-bilden. Du ställer själv in fördröjningen, eller trycker
på **Synka** när du ser en målgång i tv.

## Installera i Chrome, Edge, Brave eller Arc

1. Ladda ner repot (grön **Code**-knapp → *Download ZIP*) och packa upp det.
2. Öppna `chrome://extensions` och slå på **Utvecklarläge** uppe till höger.
3. Klicka **Läs in okomprimerat tillägg** och välj mappen `extension`.
4. Öppna en livesida på live.fis-ski.com.

## Installera i Firefox (140 eller senare)

Firefox installerar bara tillägg som Mozilla har signerat. Signeringen är
gratis och automatisk, och tillägget behöver inte publiceras.

1. **Packa tillägget.** Zippa *innehållet* i mappen `extension`, så att
   `manifest.json` ligger direkt i zip-filen och inte i en undermapp.
   - Mac: öppna mappen `extension`, markera allt, högerklicka och välj
     *Komprimera*.
   - Med Node: `npm install && npm run build:firefox` ger
     `dist/skidtajming-firefox.zip`.
2. **Signera.** Logga in på <https://addons.mozilla.org/developers/> och välj
   *Submit a New Add-on*. Välj **On your own** (egen distribution, inte
   publicerad) och ladda upp zip-filen. Granskningen är automatisk och tar
   oftast några minuter.
3. **Installera.** Ladda ner den signerade `.xpi`-filen från sidan för
   tillägget och dra den till ett Firefox-fönster. Bekräfta installationen.

Syns inte panelen på live.fis-ski.com? Gå till `about:addons` → Skidtajming →
fliken *Behörigheter* och tillåt åtkomst till live.fis-ski.com.

**Prova utan att signera:** gå till `about:debugging` → *Den här Firefox* →
*Läs in tillfälligt tillägg* och välj `extension/manifest.json`. Tillägget
försvinner när Firefox startas om.

**Nya versioner:** höj `version` i `extension/manifest.json`, zippa igen och
ladda upp under *Upload New Version* på samma sida.

## Safari och userscript

`extension/skidtajming.js` är också ett userscript.
Det fungerar i till exempel Tampermonkey eller appen *Userscripts* för Safari.

## Använda

- En liten panel nere till höger visar fördröjningen (⏱ 30 s). Klicka för att
  öppna den.
- **−5 / −1 / +1 / +5**, eller skriv ett värde direkt. Värdet sparas till nästa
  gång.
- **🏁 Synka – tryck vid målgång i tv:** tryck i samma ögonblick som en åkare går
  i mål i tv. Tillägget ser hur länge sedan den senaste målgången (eller
  mellantiden) registrerades i realtid och ställer in fördröjningen efter det,
  med 2 s marginal. Finjustera sedan med knapparna vid behov.
- När sidan öppnas täcks den av en ruta som räknar ner. Ingenting visas förrän
  datan är minst lika gammal som fördröjningen. Med **Visa ändå** tar du bort
  rutan ändå.
- Sätter du fördröjningen till 0 kommer sidan ikapp realtid.

## Så fungerar det

Tillägget körs i sidan innan FIS-appen startar. Det fångar appens anrop
(`fetch` och `XMLHttpRequest`) mot livedatan. Det hämtar själv datan i realtid,
sparar varje version med tidsstämpel och lämnar till appen först den version som
är minst *fördröjningen* gammal. FIS egen sida och layout används som vanligt.

FIS har två olika livesystem, och tillägget hanterar båda:

| Sidor | Exempel | Protokoll |
|---|---|---|
| Alpint, snowboard, freestyle m.fl. | `lv-al5001.htm` | `main.xml` + numrerade `updtN.xml` (ändringar sedan N) |
| Längd, backhoppning, nordisk kombination | `cc-1587/results-pda.htm` | Hela filer under `/mobile/cc-1587/` som hämtas om och om igen |

## Kända begränsningar

- Om du **ökar** fördröjningen under ett alpint lopp kan redan visad data inte
  tas tillbaka. Sidan står då still tills den nya fördröjningen har passerats.
- Längdsidan: en vy som du öppnar för första gången mitt i loppet (till exempel
  en ny mellantid) är tom tills fördröjningen har passerat. Annars skulle den
  visa realtidsdata.
- Klickar du på en enskild åkare på den alpina sidan hämtas detaljerna i
  realtid.
- Laddar du om sidan byggs fördröjningen upp igen från början.
- Tillägget bygger på hur FIS sidor fungerar i dag och kan behöva uppdateras om
  FIS ändrar dem.

## Tester

End-to-end-testerna laddar FIS riktiga sidor i Chromium (Playwright) och
simulerar livedatan:

```bash
npm install
npx playwright install chromium
npm test
npm run lint:firefox
```
