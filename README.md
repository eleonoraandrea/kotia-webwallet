# Kotia Web Wallet

Wallet web multiutente non-custodial pubblicato su
[webwallet.kotia.cash](https://webwallet.kotia.cash/).

L’interfaccia è disponibile in inglese, russo, tedesco, spagnolo e italiano, con
tema chiaro/scuro. Crea un wallet, ripristinalo dalla frase BIP39 (parole
inglesi) o apri un backup JSON. Il wallet usa il primo indirizzo al percorso
`m/0'/0'/0'`, senza passphrase BIP39, e mostra l’indirizzo Kotia principale in
formato legacy che inizia con `K` (con CashAddr come formato secondario). La
frase e la chiave privata rimangono in memoria nel browser mentre il wallet è
aperto; l’API riceve solo l’hash pubblico per consultare la catena e le
transazioni già firmate per l’invio. Il JSON esportato **non è cifrato** e
contiene la frase: conservalo offline.

Il nodo indicizza la catena dal blocco iniziale. La dashboard mostra l’altezza
dell’indice, del nodo e degli header: saldo e cronologia sono parziali durante
la sincronizzazione. Gli invii si sbloccano solo con nodo e indice aggiornati e
`ENABLE_SEND=1`. La cronologia mostra le operazioni confermate; l’ID di un invio
accettato viene mostrato subito. Sono supportati wallet P2PKH a chiave singola
e destinatari P2PKH/P2SH. Staking, CoinJoin, stealth e importazione di file
`wallet.dat` sono fuori perimetro.

## Avvio e stato

```sh
docker compose up -d --build
docker compose ps
curl -fsS https://webwallet.kotia.cash/api/status
docker compose exec -T kotiad kotia-cli -datadir=/data -rpccookiefile=/rpc/.cookie getblockchaininfo
```

Il Compose include i binari Kotia Linux amd64 in `bin/`, il nodo mainnet e
l’app web. L’RPC `46173` è in ascolto solo sul loopback dello spazio di rete
condiviso tra app e nodo; si autentica con un cookie condiviso in sola lettura
per l’app. Sul computer sono pubblicati `46174/tcp` per il P2P e la porta web
`4321` su `127.0.0.1`. Il volume `kotia-webwallet-data` contiene la blockchain;
`webwallet_wallet-data` contiene l’indice. Non serve un account sul server.

## Cloudflare Tunnel

La zona `kotia.cash` instrada `webwallet.kotia.cash` al tunnel `webwallet-kotia`
tramite `docker/cloudflared.yml`. Le sue credenziali sono in
`secrets/cloudflared.json` (permessi `600`, escluse dal contesto Docker e da
Git). Sul computer attuale `kotia-webwallet-tunnel.service` esegue `cloudflared`
con lo split tunnel IVPN, perché la connessione VPN non raggiunge l’edge
Cloudflare su `7844/tcp`. Il servizio è abilitato all’avvio:

```sh
systemctl --user status kotia-webwallet-tunnel.service
journalctl --user -u kotia-webwallet-tunnel.service -n 25
```

Su un host con accesso diretto all’edge e networking host Docker è possibile
eseguire il connettore nel Compose tramite `docker compose --profile tunnel up
-d`. Il processo container deve poter leggere la credenziale; il Compose
assume che il proprietario locale abbia UID/GID `1000:1000`.

## Verifica su regtest

```sh
npm ci
npm test
```

Il test usa Node.js 26 e i binari in `bin/`. Avvia nodo e app isolati, verifica
il ripristino da seed e JSON, mina KOT regtest, firma e trasmette un pagamento,
quindi controlla lo storico dopo la conferma. La generazione dei blocchi
regtest può richiedere alcuni minuti.
