# CarryForge – boosting-markedsplass

Node.js + Express + Socket.io + SQLite (innebygd `node:sqlite`, krever Node 22.5+).

## Start
```
npm install
node server.js
```
Åpne http://localhost:3000

## Demo-brukere (opprettes automatisk første gang)
| Rolle  | E-post           | Passord  |
|--------|------------------|----------|
| Admin  | admin@demo.test  | admin123 |
| Pro    | pro@demo.test    | pro123   |
| Pro    | pro2@demo.test   | pro123   |
| Kunde  | kunde@demo.test  | kunde123 |

Slett `data.db` for å nullstille alt.

## Din egen admin-konto
```
node create-admin.js din@epost.no DittSterkePassord "Ditt Navn"
```
Oppretter en admin-konto, eller gjør en eksisterende konto til admin og setter nytt passord. Passordet må ha minst 10 tegn.
På Railway lages admin-kontoen automatisk fra `ADMIN_EMAIL` og `ADMIN_PASSWORD` første gang siden starter.

## Funksjoner
- Forside med spill, populære tjenester, "slik fungerer det", anmeldelser, FAQ
- Tjenesteside med valg (region, nivå, express osv.) og live pris
- Kunde: registrering, bestilling, checkout, "Mine ordre", anmeldelse etter fullført ordre
- **Privat live-chat per ordre** mellom kunde og pro (admin ser og kan skrive i alle), "skriver…"-indikator, varsler
- **Pro-panel**: nye betalte ordre dukker opp live, "Take order", oppdater fremdrift og status
- **Admin-panel**: statistikk, alle ordre (filter, søk, tildel pro), brukere/roller, opprett pros, rediger spill og tjenester (priser og valg)

## Før lansering
- **Stripe er eneste betalingsmåte** – både for ordre og for kjøp av kreditt (se RAILWAY-GUIDE.md, steg 7b). Uten `STRIPE_SECRET_KEY` kan ingen betale. For å teste lokalt, start med testnøkkelen din: `$env:STRIPE_SECRET_KEY="sk_test_..."; node server.js`
- Bytt navn/logo (søk etter "CarryForge"), skriv egne vilkår/personvern/refusjonsregler.
- HTTPS og sikker cookie ordnes automatisk når `NODE_ENV=production`.
