# Slik får du CarryForge på nett med Railway

Railway, GitHub og Stripe endrer menyene sine av og til, så knappene kan hete litt annerledes enn her.

## Steg 1 – Lag kontoer
1. **GitHub**: https://github.com/signup
2. **Railway**: https://railway.com. Logg inn med GitHub, så kobles kontoene sammen.
3. **Stripe**: https://dashboard.stripe.com/register
4. Railway trenger en betalt plan (Hobby, ca. $5 i måneden) for at siden skal være oppe hele tiden. Legg inn kort under **Account → Billing**.

## Steg 2 – Last opp koden til GitHub
1. Gå til https://github.com/new
   - Repository name: `carryforge`
   - Velg **Private**
   - Ikke kryss av for README eller .gitignore. De finnes allerede.
   - Trykk **Create repository**
2. Åpne PowerShell i mappen med prosjektfilene og kjør dette (bytt ut `DITT-BRUKERNAVN`):
   ```
   git init
   git add .
   git commit -m "Første versjon"
   git branch -M main
   git remote add origin https://github.com/DITT-BRUKERNAVN/carryforge.git
   git push -u origin main
   ```
   Første gang åpnes et vindu der du logger inn på GitHub.
3. Last inn GitHub-siden på nytt. Du skal se `server.js`, `wallet-lobbies.js`, `public/` og så videre, men **ikke** `node_modules` eller `data.db`.

## Steg 3 – Opprett prosjektet på Railway
1. Gå til https://railway.com/new
2. Velg **Deploy from GitHub repo** og deretter `carryforge`. Gi Railway tilgang til repoet hvis den spør.
3. Railway begynner å bygge med en gang. Det er normalt at den **første** oppstarten feiler, fordi variablene ikke er lagt inn ennå.

## Steg 4 – Legg til en lagringsdisk (Volume)
Uten disk slettes alle brukere, ordre, chatter, kreditt og saldoer hver gang siden oppdateres.
1. Trykk **+ Create** i prosjektet (eller høyreklikk på lerretet) og velg **Volume**.
2. Koble den til `carryforge`-tjenesten.
3. Skriv `/data` som **Mount path**.

**Om databasen:** Siden bruker SQLite, som er en database i én fil. Du trenger ikke sette opp noen egen database, og du trenger ikke kjøre SQL. Første gang siden starter, lager den `/data/data.db` selv, med alle tabeller, admin-kontoen og spillkatalogen. `schema.sql` viser bare hvordan tabellene ser ut.

## Steg 5 – Grunnvariabler og admin-konto
Klikk på `carryforge`-tjenesten, gå til **Variables** og legg inn:

| Navn | Verdi |
|---|---|
| `NODE_ENV` | `production` |
| `DATA_DIR` | `/data` |
| `ADMIN_EMAIL` | e-posten du vil bruke som admin |
| `ADMIN_PASSWORD` | et sterkt passord på minst 10 tegn, som du ikke bruker andre steder |

- Ikke legg inn `PORT`. Den setter Railway selv.
- Trykk **Deploy** eller **Apply changes**.
- Admin-kontoen lages første gang siden starter. Endrer du variablene senere, skjer det ingenting med kontoen.
- Vil du lage eller nullstille en admin senere, åpner du tjenesten i Railway og kjører `node create-admin.js <e-post> <nytt-passord>` i tjenestens shell. Det kan du også gjøre lokalt med Railway CLI: `railway ssh`.

## Steg 6 – Få en nettadresse
1. Gå til **Settings → Networking → Generate Domain**. Du får en adresse som `carryforge-production.up.railway.app`.
2. Åpne adressen. Forsiden skal vise **Call of Duty** og **Valorant**.
3. Gå til `/login` og logg inn med admin-e-posten og passordet ditt.

Eget domene kan du koble på nå eller senere (steg 10). Gjør du det nå, bruker du det domenet i stegene under, ikke Railway-adressen.

## Steg 7 – Koble til Stripe (eneste betalingsmåte)
All betaling skjer gjennom Stripe: bestillinger og påfyll av kreditt til Warzone-lobbyer. Uten Stripe er betalingsknappene slått av.

**Test først med testnøkler, så ingen ekte penger trekkes.**
1. I Stripe Dashboard slår du på **Test mode** (bryteren øverst).
2. Gå til **Developers → API keys** og kopier **Secret key** (`sk_test_...`).
3. Legg dette inn i Railway under **Variables**:

   | Navn | Verdi |
   |---|---|
   | `STRIPE_SECRET_KEY` | `sk_test_...` |
   | `STRIPE_CURRENCY` | `usd` (eller `eur` / `nok`) |
   | `BASE_URL` | adressen til siden, f.eks. `https://carryforge-production.up.railway.app` |

4. Lag en webhook. Det er den som gir beskjed til siden når kunden har betalt:
   - Gå til Stripe: **Developers → Webhooks → Add endpoint** (kan hete «Add destination»).
   - Skriv inn **Endpoint URL**: `https://DIN-ADRESSE/api/stripe/webhook`
   - Velg disse **Events**: `checkout.session.completed` og `checkout.session.async_payment_succeeded`
   - Lagre, trykk **Reveal signing secret** og kopier `whsec_...`
   - Legg den inn i Railway som `STRIPE_WEBHOOK_SECRET`.
5. Vent til Railway har startet på nytt.

## Steg 8 – Stripe Connect (utbetalinger til pros)
Pros får 80 % av alt de tjener på fullførte ordre og lobbytid. Nettsiden beholder 20 %.

**Slik fungerer en utbetaling:**
1. Når saldoen til en pro er minst $250, trykker pro-en **Request withdrawal**.
2. Du **godkjenner** eller **avviser** forespørselen i **Admin → Payouts**.
3. Har pro-en koblet til Stripe, sendes pengene automatisk når du godkjenner. Ellers betaler du selv og trykker **Mark paid**.

**Oppsett:**
1. I Stripe Dashboard: **Connect → Get started**. Velg **Express**-kontoer og fyll ut plattformprofilen.
2. Valgfrie variabler i Railway:

   | Navn | Verdi |
   |---|---|
   | `PLATFORM_FEE_PERCENT` | `20` (andelen nettsiden beholder) |
   | `PAYOUT_MINIMUM` | `250` (minstebeløpet for å be om uttak) |
   | `CONNECT_COUNTRY` | f.eks. `NO`, landet pro-kontoene opprettes i |

3. Hver pro går selv til **Pro panel → Earnings & payouts → Set up automatic payouts** og legger inn ID og bankkonto hos Stripe.
4. Utbetalingene tas fra Stripe-saldoen din. Kundepenger blir vanligvis tilgjengelige etter noen dager. Er saldoen for lav når du godkjenner, prøver systemet på nytt hver time.

## Steg 9 – Sett opp pros og test hele flyten
1. **Lag pro-kontoer**: **Admin → Users & pros**.
2. **Gi tilgang**: trykk **Edit access** på hver pro og kryss av for
   - hvilke tjenester pro-en kan ta (eller «All boosting services»)
   - **Can open Warzone lobbies** hvis pro-en skal kunne lage lobbyer
3. **Test en bestilling**: åpne et inkognitovindu, registrer en testkunde, velg en tjeneste og betal.
   - Testkort: `4242 4242 4242 4242`, en hvilken som helst fremtidig dato og en hvilken som helst CVC.
   - Ordren skal bli «betalt», og pro-en ser den på order board.
4. **Test chatten**: logg inn som pro i et annet vindu, ta ordren og skriv i chatten.
5. **Test lobbyen**:
   - Som pro: åpne **Warzone lobby** og lag en lobby.
   - Som kunde: fyll på kreditt under **Wallet** (testkort), og join lobbyen.
   - Som pro: trykk **Charge & end**. Kunden skal bli koblet av og få en takkemelding.
6. **Sjekk webhooken**: under **Developers → Webhooks** i Stripe skal hendelsene ha svaret **200**.
7. **Ved feil**: se **Deployments → View logs** i Railway.

**Når alt fungerer, går du live:**
1. Fullfør aktiveringen av Stripe-kontoen (bedriftsinfo og bankkonto).
2. Slå av Test mode og hent **live** secret key (`sk_live_...`).
3. Lag webhooken **på nytt i live-modus**. Den får en ny `whsec_...`.
4. Bytt ut `STRIPE_SECRET_KEY` og `STRIPE_WEBHOOK_SECRET` i Railway med live-verdiene.
5. Hvis du har brukt Connect i testmodus, må pros koble til Stripe på nytt i live-modus.

## Steg 10 – Eget domene
1. Kjøp domenet hos for eksempel Domeneshop, Namecheap eller Cloudflare.
2. I Railway: **Settings → Networking → Custom Domain**, og skriv f.eks. `www.dittdomene.no`.
3. Legg inn **CNAME**-oppføringen Railway viser, i DNS hos domeneselskapet.
4. Vent fra noen minutter til noen timer. HTTPS ordnes automatisk.
5. Oppdater `BASE_URL` i Railway og webhook-adressen i Stripe til det nye domenet.

## Steg 11 – Oppdatere siden senere
Hver gang koden endres:
```
git add .
git commit -m "Beskriv endringen"
git push
```
Railway bygger og starter siden på nytt av seg selv. Dataene på `/data` blir liggende.

## Steg 12 – Backup
- Åpne Volumet i Railway og slå på **Backups** hvis planen din har det.
- Ta i tillegg en manuell backup en gang iblant.

## Admin-panelet i korte trekk
| Hvor | Hva du gjør der |
|---|---|
| **Payouts** | Godkjenne, avvise eller markere uttak som betalt |
| **Users & pros** | Lage pros og styre tilgangen deres (**Edit access**) |
| **Games & services** | Vise eller skjule spill («Shown on site»), legge til nye spill og tjenester |
| **Orders** | Følge alle ordre og sette dem til **Refunded**, som refunderer via Stripe automatisk |

## Før du tar imot ekte kunder
- [ ] Stripe er testet med testkort og byttet til live-nøkler
- [ ] Navn og logo er byttet fra «CarryForge» til ditt eget
- [ ] Du har sider for vilkår, personvern (GDPR) og refusjon
- [ ] Du har et registrert foretak som kan ta imot betaling
- [ ] Du har sjekket at Stripe tillater boosting-tjenester og pro-utbetalinger i landet ditt

Del aldri `sk_...`- eller `whsec_...`-nøklene, og legg dem aldri i koden eller på GitHub. De hører bare hjemme i Railway Variables.
