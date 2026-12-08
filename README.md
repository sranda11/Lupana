# Lupana

## Pracovný Gmail

Lupana používa Google OAuth a Gmail API na čítanie pracovnej schránky priamo z prehliadača.

1. V [Google Cloud Console](https://console.cloud.google.com/) vyber projekt a zapni **Gmail API**.
2. V **Google Auth Platform** nastav publikum. Pri externom projekte v režime Testing pridaj `info@lupana.sk` medzi testovacích používateľov. Ak organizácia Google Workspace umožňuje interné publikum, môžeš použiť interný prístup.
3. Vytvor OAuth klienta typu **Web application**. Do **Authorized JavaScript origins** pridaj `https://sranda11.github.io`.
4. Na stránke [Komunikácia k zákazkám](https://sranda11.github.io/Lupana/komunikacia.html) vyber zákazku a otvor **Priradiť vlákno z Gmailu → Nastavenie Google pripojenia**. Ulož Client ID a pripoj pracovný Gmail.

Client ID sa uloží v prehliadači. Prístupový token sa drží v pamäti počas otvorenia aplikácie. Gmail archivuje originály a prílohy. Lupana ukladá text priradených správ, súhrn a zmeny lokálne v IndexedDB. Pri otvorení priradenej zákazky s aktívnym pripojením sa vlákna obnovia. Keď je Gmail odpojený, komunikácia sa dá doplniť aj ručným vložením.
