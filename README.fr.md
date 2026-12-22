# token-eco

*[English version](README.md)*

Un plugin Claude Code personnel qui cherche à réduire la consommation de tokens (voir **Benchmarks** pour ce qu'il
obtient et n'obtient pas). Il apporte :

- un **serveur MCP** d'outils de fichiers économes en tokens ;
- une courte **consigne de session** (hook SessionStart) pour que l'agent par défaut les utilise et groupe ses appels ;
- un agent strict optionnel `eco` (plus `eco-explore`, un explorateur en lecture seule peu coûteux, sur Haiku) ;
- un **hook PreToolUse** pour tous les agents : sorties Bash compactées, appels Read/Grep coûteux redirigés ;
- un **avertissement avant une reprise coûteuse** : en session interactive, un message envoyé plus d'une heure après
  la dernière réponse, sur un contexte de plus de 100K tokens, est retenu une fois avec le coût de réécriture du cache
  de prompt expiré (`/clear` pour une nouvelle tâche, ou renvoyer le message pour continuer) ;
- un **dashboard web local**, par projet, et un résumé dans le terminal des économies (**estimées**).

## Outils MCP

| Outil | Ce qu'il fait | Référence « native » utilisée pour l'estimation |
|---|---|---|
| `read` | `name` → le code de ce symbole (doc, `template <…>`, surcharges ; définition préférée au prototype) ; `start`/`end` → plage ; `pattern` → lignes du fichier qui correspondent, avec contexte ; rien → fichier entier s'il est court, sinon un plan ; `targets` → jusqu'à 20 lectures en un appel (plafond : 40K caractères, ≈ 16K tokens) | fichier entier / Read de la même plage |
| `search` | regex groupée par fichier, totaux exacts ; `mode` `lines`/`files`/`count` ; `symbols: true` → chaque résultat étiqueté avec sa fonction/classe englobante (`› name L12-30`) ; `expand: true` → toute la fonction/classe englobante de chaque résultat (≤ 150 lignes chacune, 24K caractères ≈ 10K tokens par recherche) : recherche + lecture en un appel ; `queries` → jusqu'à 10 recherches en un appel ; pas de `pattern` + `glob` = liste de fichiers | mêmes lignes au format `grep -rn` (+ Read des plages étendues) |
| `edit` | N remplacements exacts (`old_string`/`new_string`/`replace_all`) en un appel, tout ou rien ; si un texte est introuvable, l'erreur montre le passage le plus proche (autre indentation, ligne correspondante, mots communs) à recopier tel quel | extraits renvoyés par N appels `Edit` natifs |
| `eco_report` | résumé des économies ; `dashboard: true` lance le dashboard | – |

**Pourquoi grouper** : chaque appel d'outil est un tour complet qui relit tout le contexte depuis le cache du prompt
(≈ 75K tokens par tour dans une vraie session) ; le nombre d'appels pèse donc plus sur le coût que la taille de chaque
résultat. Tous les outils acceptent des lots, et la consigne de session les demande.

**Par défaut : agent principal strict `eco`** (`settings.json` → `"agent": "token-eco:eco"`). Dans les sessions réelles
mesurées, il a traité 6 à 10 % de tokens de moins que Claude Code seul (contexte plus petit, moins de lectures de cache),
alors que le mode « outils seuls » non (voir Benchmarks) ; le coût en dollars était à peu près le même car il écrivait
plus. Pour garder ton agent habituel (il reçoit quand même les outils, la consigne de 5 lignes et le hook), retire la
ligne `"agent"` du `settings.json` du plugin. L'agent `eco` n'a ni Read/Grep/Glob/Edit/NotebookEdit natifs, ni les outils
d'automatisation/distants rarement utilisés (Cron*, DesignSync, worktrees, PushNotification, RemoteTrigger,
ReportFindings, ScheduleWakeup, SendMessage, Workflow, ListAgents ; depuis la v0.7.5 aussi Artifact et SendFeedback,
dont les descriptions font plusieurs milliers de tokens relus à chaque tour, non re-mesuré). Mesuré (avant la v0.7.5) : tourner en agent personnalisé coûte ~5K
tokens de prompt en plus par session ; avec ces retraits, le préfixe d'eco fait 39,3K tokens contre 40,0K pour Claude Code
seul (44,2K avant). Il garde Task, Bash, Write, WebFetch, WebSearch, Monitor, TaskStop, Skill et ToolSearch. Pour
récupérer un outil retiré, supprime-le de `disallowedTools` dans `agents/eco.md`. `alwaysLoad: true` : outils chargés
d'emblée, pas de tour `ToolSearch`.

## Hook (tous les agents, y compris les tiens)

- **Sorties Bash compactées** : tests, builds, installations et commandes git sont réécrits de façon transparente vers
  `server/dist/run.js` (code de sortie conservé ; erreurs et échecs toujours conservés). Détecte les outils lancés via
  `.venv/bin/`, `node_modules/.bin/`, `uv run`/`poetry run`, `python -m`. Dans des enchaînements comme
  `cd x && pytest -q; git status` (`;`, `&&`, `||`), chaque partie bavarde est réécrite et les autres gardées telles
  quelles ; `| tail -N`, `| head -N` et `2>&1` sont gérés. Les permissions sont respectées : une règle deny sur une
  partie → rien n'est réécrit ; toutes les parties autorisées (ou git status/log/diff/show, `cd`) → autorisé ; sinon
  Claude Code demande comme d'habitude. Tout ce qui contient `$(…)`, des backticks, des heredocs, `( )`/`{ }`, des
  boucles/conditions, un `&` en arrière-plan ou des modes watch/dev est laissé tel quel.
- **Read d'un gros fichier** (> 300 lignes, sans offset/limit) → refusé une fois, et le message contient le plan (pas de
  tour perdu). **Grep en mode `content`** → refusé une fois, avec un renvoi vers `search`. Le même appel répété dans les
  10 minutes passe, donc un agent sans les outils token-eco n'est jamais bloqué.
- `/eco-adopt [agent…]` : ajoute les outils token-eco et un court bloc de consignes à tes agents qui ont une liste
  `tools:` restreinte (demande confirmation, garde des copies `.bak`).
- `/eco-models [agent…]` : montre sur quel modèle chaque type de sous-agent a réellement tourné (d'après les logs),
  combien de fois son lancement portait un modèle explicite, et un modèle moins cher quand son rôle le permet (ni
  édition ni Bash → Haiku, le reste → Sonnet), avec l'économie estimée. Demande avant de changer un `model:`. La
  suggestion vient du rôle seulement : la qualité des réponses n'est pas mesurée. Le même tableau est dans le
  dashboard.

## Installation

**Prérequis** : Claude Code, et Node ≥ 22.13 dans le `PATH` (`node -v` ; le dashboard utilise `node:sqlite`).
`server/dist/` est commité : rien à compiler ni à `npm install`.

**1. Ajouter le marketplace et installer** (dans Claude Code) :
```
/plugin marketplace add budocay/token-eco
/plugin install token-eco@token-eco-marketplace
```
ou depuis un terminal :
```
claude plugin marketplace add budocay/token-eco
claude plugin install token-eco@token-eco-marketplace --scope user
```
Depuis un clone local : `/plugin marketplace add /chemin/vers/token-eco`.

**Le serveur MCP s'installe avec le plugin** : aucun `claude mcp add` à lancer, rien à mettre dans ton propre
`.mcp.json`. Le plugin embarque son `.mcp.json`, et Claude Code démarre `server/dist/index.js` depuis la copie
installée à chaque session (`alwaysLoad` : les 4 outils sont là dès le premier tour). Les hooks, agents et commandes
arrivent de la même façon. Les outils s'appellent `mcp__plugin_token-eco_token-eco__read` / `search` / `edit` /
`eco_report`.

Serveur MCP seul, sans le plugin (ni hook, ni agent, ni commande ; les outils s'appellent alors
`mcp__token-eco__*`, que la couverture du dashboard ne compte pas) :
```
git clone https://github.com/budocay/token-eco
claude mcp add --scope user token-eco -- node /chemin/absolu/vers/token-eco/server/dist/index.js
```
Ne pas faire les deux : deux copies du serveur chargent deux fois les descriptions d'outils à chaque tour.

**2. Redémarrer Claude Code** (fermer toutes les sessions ouvertes : une session garde les plugins de son démarrage,
et une session reprise, `claude -c` / `--resume`, garde son ancien agent principal). En lancer une nouvelle avec `claude`.

**3. Vérifier** qu'il est vraiment utilisé :
- `/mcp` → le serveur `token-eco` est connecté (listé sous le plugin). « Failed to connect » : vérifier `node -v`
  (≥ 22.13) dans le shell d'où Claude Code est lancé, puis redémarrer. Une seconde entrée `token-eco` en échec
  n'apparaît que si Claude Code est ouvert dans un clone de ce dépôt (son `.mcp.json` a besoin du chemin du plugin) :
  la désactiver là avec `"disabledMcpjsonServers": ["token-eco"]` dans `.claude/settings.local.json` ;
- `/eco-dashboard` → dans **Sessions**, la colonne **Agent** affiche `token-eco:eco` pour les nouvelles sessions, et
  les notes ⚠ sous « Sessions réelles » disent ce qui contourne encore les outils ;
- `/eco-stats` → la même chose dans le terminal.

**Mise à jour** : `claude plugin marketplace update token-eco-marketplace && claude plugin update token-eco@token-eco-marketplace --scope user`,
puis redémarrer. **Désinstallation** : `/plugin` → token-eco → désinstaller (les données restent dans `~/.token-eco/`).

### Si les outils sont peu utilisés

Les outils n'économisent que s'ils sont appelés. Mesuré sur des sessions réelles, les causes habituelles sont :
- **Un autre plugin définit l'agent principal** (`"agent"` dans son `settings.json`) : un seul l'emporte, et les
  outils deviennent alors facultatifs. Désactive ce plugin, ou retire la ligne `"agent"` du `settings.json` de
  token-eco si tu préfères l'autre (le hook s'applique quand même).
- **Tes propres agents ont une liste `tools:`** (typique des relecteurs en lecture seule : `Read, Grep, Glob`) : ils
  ne peuvent pas appeler token-eco du tout. Ajoute `mcp__plugin_token-eco_token-eco__read, mcp__plugin_token-eco_token-eco__search`
  (lecture seule), ou lance `/eco-adopt`. Si ces fichiers sont générés, modifie le générateur.
- **Les agents lisent les fichiers via Bash** (`cat`, `sed -n`, `grep`) : le hook redirige les `cat` complets de gros
  fichiers, et la consigne de session interdit le reste, mais les `sed -n` / `grep` ciblés passent encore.
- **Le fil principal ne fait qu'orchestrer** : dans les projets où il délègue tout, toute la lecture se fait dans les
  sous-agents et la conversation principale ne montre aucun appel token-eco. Regarde plutôt « Outils les plus
  utilisés » (`sub:eco:…`).

## Utilisation

- `/eco-stats [jours]` : résumé dans le terminal : estimations par appel (aujourd'hui, 7 jours, total, par outil, par
  projet) et les **sessions réelles** des 30 derniers jours (ou du nombre de jours donné) d'après les logs Claude Code :
  couverture des outils, répartition du coût, coût par tour comparé au même nombre de jours d'avant, et les leviers.
- `/eco-dashboard` : lance le dashboard sur `http://127.0.0.1:4777` et ouvre le navigateur.
- `/eco-statusline` : les économies dans la barre d'état de Claude Code.
- Hors de Claude Code : `node server/dist/cli.js <stats [jours]|models [jours]|statusline|dashboard|serve|stop>`.

**Dashboard** : barre latérale des projets (tous, ou un seul, triés par dernière activité, une couleur chacun), période
7 j/30 j/90 j/Tout, choix du modèle pour les tarifs, indicateurs (estimations par appel : dollars, tokens évités,
réduction, appels), une partie **Sessions réelles** (vrais tokens par tour / par session et coût d'après les logs Claude
Code, avec vs sans token-eco, sessions récentes avec leur agent principal, notes ⚠ sur ce qui contourne les outils), graphique quotidien empilé par projet (ou par outil dans un projet)
avec légende cliquable, barres par outil et par projet, carte des tarifs, compteurs du hook, appels récents filtrables.
Un projet = son dépôt git principal : sous-dossiers et worktrees git y sont regroupés, et la vue d'un projet a une carte
**Worktrees et dossiers** ; les dossiers de benchmark/temporaires (`excludeProjects`) restent hors de la barre latérale.
Thème clair/sombre/auto, choix de langue **EN/FR** (par défaut celle du navigateur). N'écoute que sur 127.0.0.1 et
rejette les en-têtes `Host` étrangers.

## Tarifs et estimations

- Prix : table officielle d'Anthropic dans `server/src/pricing.ts` (USD par million de tokens, MTok ; vérifiée le
  2026-12-22). Fable 5.2 / 5 et Mythos sont inclus ; les requêtes Haiku 5.5 au-delà de 100K tokens de prompt sont
  comptées ×5 ; une version de modèle absente de la table est comptée au prix du modèle listé le plus récent de sa
  famille.
- Un résultat d'outil est écrit une fois dans le cache du prompt (écriture 5 minutes), puis relu depuis le cache à chaque
  tour suivant. Un token économisé vaut donc `cacheWrite5m + laterTurns × cacheRead`. Par défaut : Claude Sonnet 5.5,
  10 tours suivants → 2,50 $ + 10 × 0,10 $ = **3,50 $ par MTok économisé**.
- Les tokens sont estimés à 1 token ≈ 2,5 caractères (`server/src/tokens.ts`, seul endroit à modifier). Mesuré avec
  le tokenizer des modèles actuels (Claude 4.7 et suivants) : 2,2-2,4 caractères par token sur du TypeScript, 2,4 sur
  du Markdown. Jusqu'à la v0.7.4 l'estimation était de 4 caractères : les appels enregistrés avant la v0.7.5 comptent
  environ 40 % de tokens en moins pour le même texte, et les chiffres en tokens des bancs ci-dessous qui ne viennent
  pas des logs utilisent l'ancienne estimation.
- Non compté : les allers-retours évités, ni la lecture complète préalable qu'exige l'`Edit` natif.
- Affichage : tokens en `950`, `12.3K`, `4.56M` (valeur exacte au survol) ; dollars en `$1.23`, `<$0.01` (en français
  dans le dashboard : `1,23 $`).

## Données et configuration

Tout est dans `~/.token-eco/` (modifiable avec `TOKEN_ECO_HOME`) :
- `eco.db` (SQLite) : une ligne par appel (`ts`, `project` = dépôt git principal, `workdir` = dossier exact, `tool`,
  `returned_tokens`, `native_tokens_est`, `duration_ms`, `details`) et les `redirections` du hook. Les anciennes bases
  sont migrées sur place automatiquement.
- `projects.json` : cache dossier → dépôt git principal.
- `config.json` : `model` (une clé de `pricing.ts`, ex. `claude-opus-5.5`, ou `auto`), `laterTurns`, `port`,
  `excludeProjects`, `hook: { mode: "redirect" | "off", lineThreshold: 300 }`, `lang` (`auto` | `en` | `fr` : langue de
  `/eco-stats` et de la barre d'état ; `auto` suit `LANG`). Les anciennes clés sont migrées automatiquement.
  `cacheWarning: { mode: "block" | "off", idleMinutes: 60, minTokens: 100000 }` : l'avertissement avant un message
  envoyé sur un cache de prompt expiré (jamais en `claude -p` ni via le SDK, jamais pour les commandes slash).
  `subagents: { maxExplicitModel: "" | "haiku" | "sonnet" | "opus" }` (défaut `""` = désactivé) : un `model`
  explicite au lancement d'un sous-agent passe avant le `model:` de l'agent et avant `CLAUDE_CODE_SUBAGENT_MODEL` ;
  avec un plafond, le hook retire tout modèle explicite au-dessus, et ces deux réglages s'appliquent de nouveau (un
  agent déclaré `model: opus` reste en Opus). Retiré sans message : aussi quand tu as demandé ce modèle dans le chat.

## Benchmarks

Les rapports sont générés en local et ne sont pas commités.

**Ce qui a été mesuré, version par version** (détails dans les sections suivantes ; chaque chiffre est donné tel que
mesuré, y compris quand le plugin n'aide pas) :

| Version | Date | Changement | Mesure |
|---|---|---|---|
| 0.3 | 2026-10 | premiers outils + agent | A/B, 5 tâches courtes × 4, Sonnet : −8 % de coût |
| 0.4.1 | 2026-10-22 | échauffement dans le banc A/B | A/B t4-t5 × 4 : −10 % ; session réelle en 6 étapes : +17 %, puis −7 % |
| 0.5.0-0.5.3 | 2026-10-22 | agent strict de nouveau par défaut | session réelle : 0 % / −5 % (strict), +22 % / +6 % ; Opus : −1 % / **−13 %** |
| 0.6.x | 2026-10-23/26 | dashboard des sessions réelles, leviers, audit | usage réel, 30 jours : couverture 4,7 % (principal), 1,2 % (sous-agents) |
| 0.7.1-0.7.3 | 2026-10-27 | diagnostic d'adoption, redirection de `cat` | banc d'adoption, 36/36 : couverture du relecteur 0 % → 67 %, coût dans le bruit |
| 0.7.4 | 2026-10-28 | redirection seulement au-dessus de 6 000 tokens | tâche longue, 8 essais : **−37 %**, p = 0,008 |
| 0.7.5 | 2026-11-24 | prix revérifiés, estimation des tokens | tokenizer : 2,2 à 2,4 caractères par token (4 supposés avant) |
| 0.7.6 | 2026-11-24 | une période ne compte que ses propres tours | facture 30 jours affichée 6 290 $ → réelle 2 362 $ |
| 0.7.7 | 2026-11-24 | appels comptés une fois entre sessions qui se chevauchent | « évité » affiché 88,50 $ → 62,10 $ (2,6 % de la facture) |
| 0.7.8 | 2026-11-25 | modèles des sous-agents, plafond optionnel | 55 lancements sur 283 forçaient un modèle ; économie re-chiffrée 354 $ / 30 jours ; tâche longue avec sous-agents Sonnet ou Opus : même réussite, 1,17 $ contre 3,88 $ |
| 0.7.9-0.7.13 | 2026-12 | période des stats et tendance, prix Opus 5.6 / Sonnet 5.6, lectures d'images sorties de la couverture, lectures de fichiers par Bash comptées | usage réel, 30 jours, 1 614 $ : couverture 100 % (principal), 58 % (sous-agents ; 35 % tant que les captures d'écran comptaient comme lectures natives) ; « évité » 58,65 $ = 3,6 % (est.) ; 5 262 appels Bash ont lu ou fouillé des fichiers sans token-eco (environ un tiers de toute la sortie Bash) ; coût par tour +28 % par rapport aux 30 jours d'avant (3 couples projet/modèle, tâches différentes) |
| 0.7.13 | 2026-12-22 | banc A/B sur les modèles actuels | 5 tâches courtes × 3 essais : coût −8 % (Sonnet 5.6), −8 % (Opus 5.6), **−13 %** (Fable 5.2) ; tokens −21 % / −27 % / −28 % |
| 0.7.14 | 2026-12-22 | avertissement avant un message sur un cache de prompt expiré | effet pas encore mesuré ; ce qu'il vise : 129 $ de réécritures de cache en 30 jours, 81 sur 94 après plus d'une heure |

**Hors ligne** (`cd server && npm run bench`, gratuit → `server/bench/RESULTS.md`) : sortie des outils comparée au vrai
arbre syntaxique (compilateur TypeScript, `ast` Python) sur zod, ajv, le SDK MCP et la stdlib Python (~260 fichiers,
2 600 symboles) :

| | TypeScript | JavaScript | Python |
|---|---|---|---|
| plan : déclarations trouvées / lignes pertinentes | 96 % / 92 % | 100 % / 98 % | 100 % / 98 % |
| plan : taille vs Read natif (médiane) | 10 % | 6 % | 8 % |
| lecture de symbole : bloc exact / bon début | 92 % / 99 % | 100 % / 100 % | 100 % / 100 % |
| lecture de symbole : taille vs Read natif | 5 % | 9 % | 4 % |

`search` donne exactement les mêmes résultats que `grep` (10 motifs sur 10) pour environ 49 % des tokens de `grep -rn`
(relancé le 2026-11-25, v0.7.8 : le tableau ci-dessus à un point près).
Résultats multi-langages (vérité terrain ctags) : `node bench/languages.ts` → `server/bench/LANGUAGES.md`.

**A/B réel** (`npm run bench:ab -- --model sonnet --trials 4 [--tasks t4,t5]`, payant, plafonné par `--budget`) : lance
les mêmes tâches dans `claude -p` avec et sans le plugin et compare coût réel, contexte, tours et réussite →
`server/bench/AB.md`. Désactive d'abord le plugin installé. « natif » = outils token-eco interdits et hook coupé ;
« eco » = plugin + agent `token-eco:eco` + hook. Résultats (Sonnet) : v0.3 (t1-t5 × 4) eco −8 % de coût (≈ −10 % sans le
biais du cache froid, désormais supprimé par un échauffement non compté ; `--no-warmup` pour le sauter). Dernier run,
v0.4.1, 4 essais chacun :

| Tâche | Coût natif | Coût eco | Écart | Tours natif / eco | Contexte (tok.) natif / eco | Réussite |
|---|---|---|---|---|---|---|
| t4 (recherche + lecture + édition dans zod) | 0,147 $ | 0,131 $ | **−11 %** | 4,5 / 4,0 | 173K / 158K | 4/4 · 4/4 |
| t5 (fonctionnalité + tests dans `server/`) | 0,174 $ | 0,158 $ | **−9 %** | 7,5 / 4,5 | 208K / 158K | 4/4 · 4/4 |
| **Total** | 0,321 $ | 0,288 $ | **−10 %** | | | 16/16 |

Le gain vient de tours en moins (un `search` + un `read` + un `edit` au lieu de Grep, Read et plusieurs Edit), pas de
résultats plus petits. Plancher ≈ −10 % sur les tâches courtes : ~32K tokens de prompt fixe par run. 4 essais : un écart
de quelques % n'est que du bruit.

**Modèles actuels** (2026-12-22, v0.7.13, t1-t5, 3 essais par tâche et par mode : 90 runs, aucune erreur, aucun run
natif contaminé, 37,69 $ dépensés échauffements compris ; `--max-total` arrête le banc avant une dépense totale).
Coût = somme sur les 5 tâches du coût moyen d'un run :

| Modèle | Coût natif | Coût eco | Écart | Tokens natif / eco | Réussite t1-t4 |
|---|---|---|---|---|---|
| Sonnet 5.6 | 0,849 $ | 0,779 $ | **−8 %** | 722K / 569K (−21 %) | 12/12 · 12/12 |
| Opus 5.6 | 1,702 $ | 1,567 $ | **−8 %** | 708K / 517K (−27 %) | 12/12 · 12/12 |
| Fable 5.2 | 3,543 $ | 3,080 $ | **−13 %** | 779K / 561K (−28 %) | 12/12 · 12/12 |

Eco est moins cher dans chacune des 15 cases tâche × modèle (−4 % à −15 %) ; test de permutation stratifié par
tâche : p < 0,001 pour chaque modèle. Limites : 3 essais, tâches courtes (2 à 10 tours) où le prompt fixe pèse le
plus, d'où −21 % à −28 % de tokens pour seulement −8 % à −13 % de coût. La réussite de t5 n'a été vérifiée dans aucun
des deux modes : le contrôle du banc lançait `node --test test/`, que les versions récentes de Node refusent (corrigé
après ce run) ; t5 ne compte donc que pour son coût. Ce sont des tâches courtes et scriptées, pas des sessions
réelles : pour celles-ci, voir l'usage réel plus bas.

**Sessions réelles** (`node bench/session-cost.ts <dir> <dir>… [--latest] [--cold]` : coût réel d'après les logs de
session Claude Code, sous-agents compris ; `--cold` retire le biais du cache chaud au premier tour). Une session en
6 étapes sur click 8.5.0 (explorer, corriger un bug, ajouter un type, renommer dans plusieurs fichiers, relire avec un
sous-agent, changelog), Sonnet 5.5, mêmes prompts, cache chaud, 9 contrôles d'acceptation cachés. Coût vs Claude Code
seul :

| Run | token-eco (outils, défaut) | agent strict token-eco |
|---|---|---|
| 1 (v0.4, corrigé cache froid) | +17 % | – |
| 2 (v0.4) | −7 % | – |
| 3 (v0.5.0) | 0 % | −5 % |
| 4 (v0.5.1) | +22 % | +6 % |
| 5 (v0.5.3, **Opus 5.5**) | −1 % (tokens −14 %) | **−13 %** (tokens −32 %, 27 tours contre 37) |

Toutes les sessions ont passé 9/9. Tokens réellement traités (toutes lectures/écritures de cache + sortie) : l'agent
strict a utilisé −10 % (run 3) et −6 % (run 4) ; le mode outils seuls +4 % et +29 %.

**Conclusion honnête : pas d'économie mesurable en dollars sur des sessions réelles avec Sonnet 5.5 ; une économie de
tokens modeste avec l'agent strict (2 runs, à confirmer). Avec Opus 5.5, l'agent strict a économisé 13 % du coût et 32 %
des tokens (1 run, à confirmer) :** Opus seul lit des fichiers entiers (18 Read, 17 Edit dans cette session) là où Sonnet
seul utilise `grep`/`sed`, donc les outils ciblés ont plus à économiser. Les lectures de cache sont bon marché
(0,10 $/MTok), donc moins de tokens fait à peine bouger la facture, mais ça compte pour les limites d'abonnement et la
longueur du contexte. Sonnet seul lit déjà sobrement (`grep -A`, `sed -n` enchaînés dans un seul appel Bash) ; le coût
dépend du nombre de tours, que le plugin ne réduit pas de façon fiable, et la variance d'une session à l'autre (±15 %)
dépasse tout effet. Là où il aide de façon mesurable : tâches courtes et ciblées (−10 % dans l'A/B ci-dessus), très
longues sorties de tests/builds (compaction Bash), lectures complètes de très gros fichiers (redirigées vers un plan),
et le dashboard d'usage. Leçons transformées en correctifs : search garde l'indentation (recopiée dans les edits), et
les lots `edit` en échec montrent le passage le plus proche, pour que la nouvelle tentative tienne en un appel.

**Usage réel** (30 jours des propres logs Claude Code de l'auteur, plusieurs projets, lus par le dashboard ;
2026-10-27). Les benchmarks disent ce que les outils peuvent économiser ; ceci dit s'ils ont été utilisés :

| | appels token-eco | appels natifs | part |
|---|---|---|---|
| conversation principale | 21 | 445 | 4,7 % |
| sous-agents | 112 | 9 685 | 1,2 % |

Économie estimée : environ 3 $ sur une facture de 4 283 $ (< 0,1 %) ; les sous-agents pesaient 44 % de cette facture.
Les logs ont donné les causes, affichées désormais en notes ⚠ dans le dashboard : l'agent principal d'un autre plugin
l'emportait sur `token-eco:eco` dans les sessions récentes ; les agents du projet en lecture seule (relecteurs,
sécurité, architecture) n'avaient que `Read, Grep, Glob` ; et les sous-agents lisaient les fichiers via Bash : sur
9 680 appels Bash, `cat` a renvoyé 8 Mo, `sed -n` 7 Mo et `grep` 4,8 Mo, tous relus à chaque tour suivant. Correctifs :
le hook redirige aussi `cat -n`, les `cat` de plusieurs fichiers et enchaînés ; la consigne interdit de lire via Bash ;
le dashboard montre l'agent principal de chaque session. Le jour même, une fois l'autre plugin d'agent retiré et les
relecteurs équipés de `read`/`search` : un relecteur frontend a utilisé token-eco pour **55 %** de ses appels sur les
fichiers (62 contre 50 ; 0 % avant) et le producteur frontend pour 21 % (50 contre 191, surtout des `Edit` natifs).
Un projet, quelques heures : à confirmer dans les semaines qui viennent avec le même dashboard.

**Usage réel, un mois plus tard** (mêmes logs, 30 jours jusqu'au 2026-11-24, v0.7.7 ; 19 sessions, 8 projets) :

| | 2026-10-27 | 2026-11-24 |
|---|---|---|
| conversation principale : part token-eco des appels sur les fichiers | 4,7 % | **100 %** (2 257 contre 0) |
| sous-agents : part token-eco des appels sur les fichiers | 1,2 % | **20 %** (2 131 contre 8 762) |
| appels Bash compactés | – | 15 % (4 318 sur 28 679) |
| économies estimées / facture réelle | 3 $ / 4 283 $¹ (< 0,1 %) | 62 $ / 2 366 $ (2,6 %) |
| part des sous-agents dans la facture | 44 % | 62 % |

¹ Calculé avant le correctif v0.7.6, qui comptait en entier les sessions reprises des mois précédents : surestimé.

La conversation principale est couverte ; la facture vient maintenant surtout des sous-agents, et les « économies
estimées » restent une estimation (sortie native supposée, tours en plus non comptés). Ce que les mêmes logs ont
montré, et ce qui a été fait :

- **Deux chiffres du dashboard étaient faux** et sont corrigés : la facture d'une période (v0.7.6) et le total
  évité, compté deux fois quand deux sessions d'un projet se chevauchaient (v0.7.7 ; le total recoupe maintenant la
  base au token près).
- **Les agents de projet à liste `tools:` fermée n'appelaient jamais token-eco** (9 agents, 0 appel) : `/eco-adopt`.
- **Lancements qui forcent un modèle** : 55 lancements de sous-agents sur 283 en 10 jours passaient
  `model: "opus"`, qui l'emporte sur le `model:` de l'agent et sur `CLAUDE_CODE_SUBAGENT_MODEL` (un agent déclaré
  `sonnet` a fait 585 tours en Opus en une journée). En re-chiffrant les tokens des sous-agents de la période au
  modèle que chaque rôle suggère : 354 $ sur 1 477 $. v0.7.8 : `/eco-models`, la ligne de consigne et le plafond
  optionnel. Vérifié par deux essais `claude -p` : un lancement demandé en Opus a tourné en Sonnet.
- **Les lectures via Bash sont déjà ciblées** : sur 4 101 lectures `sed`, 2 981 enchaînent plusieurs plages dans une
  seule commande et 49 seulement renvoient plus de 20K caractères (17 sur 5 314 pour `grep`). Les rediriger
  renverrait les mêmes lignes et coûterait un tour : non fait.
- **Relectures identiques** (même appel, rien de modifié entre deux) : 13 % des caractères lus (15,8M sur 121,2M),
  mais 12,9M viennent du `Read` natif des sous-agents et 1,2M de token-eco. Un cache de relectures dans `read` :
  non fait.
- **Cache de prompt 1 heure** : sur le fil principal, 358 $ d'écritures contre 808 $ estimés avec le cache 5 minutes
  (reconstructions après les pauses) : à garder. Pour les sous-agents, 571 $ contre 500 $ estimés : pas de gain net
  dans un sens ou dans l'autre.
- **Retrait d'`Artifact` et `SendFeedback` de l'agent eco** (v0.7.5) : 33 208 tokens de prompt avec ou sans, en
  `claude -p` (4 essais) : aucun gain mesuré dans ce mode.

**Bench d'adoption** (`npm run bench:adoption -- [--dry] [--models sonnet,opus] [--trials 3]`, payant sauf `--dry` ;
→ `server/bench/ADOPTION.md`). Un petit projet multi-agents comme les vrais : un `CLAUDE.md` d'orchestrateur qui
délègue, un agent `reviewer` en lecture seule avec une liste `tools:`, un agent `producer`, deux specs de 454 lignes.
Tâches : t6 = trouver 3 écarts spec/code via le relecteur, t7 = implémenter une exigence de spec via le producteur
(test caché). La copie du plugin installée sur le compte est désactivée à chaque run (sinon son `"agent"` s'applique
aussi aux runs natifs). 2026-10-27, v0.7.3, 3 essais par case, 36/36 réussites, 11,40 $ :

| Modèle principal | Tâche | Coût vs natif : eco-before / eco-after | Couverture relecteur : avant → après | Couverture producteur | Lectures via Bash natif → eco |
|---|---|---|---|---|---|
| Sonnet | t6 relecture | +22 % / +22 % | 0 % → **67 %** | – | 0 → 0 |
| Sonnet | t7 fonctionnalité | +1 % / −1 % | – | 100 % | 3,3 (16 Ko) → ≤ 1 (≤ 1 Ko) |
| Opus | t6 relecture | +4 % / −6 % | 0 % → **39 %** | – | 0 → 0 |
| Opus | t7 fonctionnalité | −1 % / −3 % | – | 90-100 % | 3,0 (15 Ko) → ≤ 2 (≤ 2 Ko) |

(Les sous-agents tournaient sur Sonnet dans les deux cas, via `CLAUDE_CODE_SUBAGENT_MODEL`, comme en usage réel.)
Donner `read`/`search` au relecteur le fait s'en servir ; le producteur s'en sert presque toujours ; les lectures via
Bash disparaissent presque. Pas d'économie mesurable sur ces tâches courtes. Le +22 % de la relecture Sonnet vient,
d'après les logs, du hook et non d'un coût fixe : il refusait la lecture d'une spec de 454 lignes (~3,6K tokens) en
renvoyant vers un outil que le relecteur n'avait pas, et celui-ci relançait puis lisait davantage. La v0.7.4 ne
redirige plus que les fichiers de plus de 6 000 tokens ; nouveau run : −11 % / +4 % (bruit).

**Tâche longue** (t8 : relecture → correction → nouvelle relecture → implémentation → relecture finale, 5 délégations,
mêmes spec et fichiers sollicités plusieurs fois ; v0.7.4, Sonnet, **8 essais par variante**, ordre des variantes
aléatoire, test de permutation exact). `eco-agent` est un contrôle : la discipline de l'agent eco écrite pour les
outils natifs, sans outils token-eco ni hook.

| Variante | Coût moyen ± é.-t. | vs natif | p (exact) | Couverture sous-agents | Lectures via Bash |
|---|---|---|---|---|---|
| native | 2,38 ± 0,60 $ | – | – | 0 % | 15,6 |
| eco-agent (agent seul) | 1,98 ± 0,61 $ | −17 % | 0,20 | 0 % | 16,1 |
| eco-before (plugin, relecteur sans les outils) | 2,09 ± 0,62 $ | −12 % | 0,36 | 26 % | 8,3 |
| **eco-after (plugin, relecteur avec read/search)** | **1,49 ± 0,51 $** | **−37 %** | **0,008** | 74 % | 5,4 |

32/32 réussites. Quand les sous-agents qui lisent utilisent les outils, la session longue coûte **37 % de moins**,
résultat significatif après correction de Holm sur les 3 comparaisons ; l'agent principal seul (−17 %) ou le plugin
sans adoption (−12 %) ne l'expliquent pas. Avec un orchestrateur Opus (3 essais seulement) : −21 % à −31 %, non
significatif. Rapport complet, méthode et limites : [`docs/rapport-benchmarks.pdf`](docs/rapport-benchmarks.pdf).

**Modèle des sous-agents** (même tâche longue t8, plugin actif, orchestrateur Sonnet, `--sub-model` ; v0.7.8,
2026-11-25, 4 essais de chaque côté, 20,18 $ dépensés). La tâche a-t-elle besoin de sous-agents en Opus ?

| Sous-agents | Réussite | Coût moyen ± écart-type | Tours des sous-agents | Couverture des sous-agents |
|---|---|---|---|---|
| Sonnet 5.5 | 4/4 | **1,17 $ ± 0,32** | 27,5 | 72 % |
| Opus 5.5 | 4/4 | 3,88 $ ± 0,90 | 51,5 | 95 % |

Même réussite (3 constantes corrigées, suite de tests et test caché au vert) pour 3,3 fois le coût avec des
sous-agents en Opus : chaque essai Opus a coûté plus cher que chaque essai Sonnet (test de permutation exact,
p = 0,029), et ils ont aussi fait plus de tours. Limites : une seule tâche, que toutes les variantes ont toujours
réussie, donc cela montre que Sonnet suffit ici, pas qu'il vaut Opus sur un travail plus dur (revue de sécurité,
architecture) ; le contrôle est réussi/échoué, pas une note de qualité ; les deux séries ont tourné l'une après
l'autre, pas en alterné ; 4 essais.

**Leçon** : avec un plugin comme celui-ci, l'adoption compte plus que la qualité des outils. Vérifie la colonne
**Agent** et les cartes de couverture avant de lire la moindre économie.

## Développement

```
cd server && npm install
npm test               # node:test
npm run typecheck
npm run build          # bundle esbuild → dist/index.js (MCP), cli.js, hook.js, run.js
```
Commite `server/dist/` après un build : le plugin tourne depuis ce dossier.

## Licence

Projet personnel, fourni tel quel. MIT (voir `LICENSE`).
