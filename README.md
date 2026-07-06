# po-chat v2 — Assistant IA local, agentique et extensible

Un chat dans le navigateur connecté à un **LLM 100% local** (via [Ollama](https://ollama.com), gratuit), avec :

- **RAG sur votre vault Obsidian** : l'assistant répond à partir des notes de l'équipe et cite ses sources ;
- **Serveurs MCP illimités** : branchez n'importe quel serveur MCP (officiel, communautaire, interne, fait maison) — le modèle appelle leurs tools et les appels s'affichent dans la conversation ;
- **Rules personnalisées** : des fichiers markdown injectés dans chaque conversation ;
- **Skills personnalisées** : des dossiers `SKILL.md` (même format que Claude Code) que l'assistant charge à la demande.

Zéro dépendance npm — trois fichiers (`server.mjs`, `mcp.mjs`, `ui.html`), Node >= 18, Windows / macOS / Linux. Aucune donnée ne sort de la machine, aucune licence.

## Installation

1. Node.js >= 18 : https://nodejs.org
2. Ollama : https://ollama.com puis :
   ```bash
   ollama pull llama3.1:8b        # chat — le function calling est requis pour les MCP
   ollama pull nomic-embed-text   # recherche sémantique
   ```
3. Lancer :
   ```bash
   node server.mjs --vault "C:\Users\moi\Obsidian\SecondCerveau"
   ```
4. Ouvrir http://localhost:8787

Modèles compatibles function calling : `llama3.1`, `qwen2.5`, `qwen3`, `mistral-nemo`, `command-r`… Si le modèle choisi ne les supporte pas, po-chat le détecte et continue sans outils (RAG seul) en vous prévenant.

## Ajouter un serveur MCP

Deux façons, au choix :

**Depuis l'interface** — bouton ⚙ Réglages → onglet « Serveurs MCP » → formulaire :
- Type **stdio** : collez la commande complète, ex. `npx -y @modelcontextprotocol/server-filesystem C:/projets` ou `uvx mcp-server-fetch` ou `docker run -i --rm mon/serveur` ou `node ./mon-mcp.mjs`
- Type **http** : URL du serveur (Streamable HTTP) + header `Authorization` optionnel

La connexion est immédiate : statut, liste des tools et erreurs éventuelles s'affichent dans le panneau. Tout est persisté dans `pochat.config.json`.

**Par fichier** — éditez `pochat.config.json` (voir `pochat.config.example.json`) puis redémarrez. C'est aussi là que vous pouvez définir des variables d'environnement par serveur (`env`).

Cas particulier — serveurs distants à OAuth (Atlassian, GitHub…) : l'OAuth n'est pas géré nativement en v1, mais le pont officiel `mcp-remote` fait l'affaire en mode stdio :

```
npx -y mcp-remote https://mcp.atlassian.com/v1/mcp/authv2
```

(collez cette commande dans le formulaire stdio ; la fenêtre OAuth s'ouvrira au premier lancement).

## Rules

Réglages → onglet « Rules » : chaque rule est un fichier `.md` du dossier `rules/`, injecté dans le system prompt de **toutes** les conversations. Exemples utiles : ton et langue, vocabulaire métier, « toujours citer le repo GitHub d'un projet », périmètre de ce que l'assistant doit refuser.

## Skills

Réglages → onglet « Skills » : chaque skill est un dossier `skills/<id>/SKILL.md` avec un frontmatter `name`/`description`. L'assistant voit le **catalogue** (id + description) dans chaque conversation ; quand une demande correspond, il charge le mode d'emploi complet via un outil interne (`use_skill`) puis le suit. C'est le même principe de divulgation progressive que les skills Claude Code — vous pouvez réutiliser vos SKILL.md existants tels quels.

Exemples : « rapport-hebdo » qui décrit comment compiler les notes de la semaine ; « fiche-ticket » qui décrit le workflow ticket → fiche (si un MCP Jira est branché).

## Fonctionnement de la boucle agentique

À chaque question : recherche des extraits pertinents du vault → prompt système (base + rules + catalogue skills + extraits) → le modèle répond ou décide d'appeler des tools MCP → po-chat exécute les appels (affichés en ⚙ dans le chat, ✓ quand terminés), réinjecte les résultats, et boucle (8 tours max) jusqu'à la réponse finale, en streaming.

## Options

| Option | Description |
|---|---|
| `--vault <chemin>` | **Obligatoire** — vault Obsidian (ou tout dossier de .md) |
| `--model <nom>` | Modèle de chat (défaut : `llama3.1:8b`) |
| `--embed-model <nom>` | Modèle d'embeddings (défaut : `nomic-embed-text`) |
| `--port <n>` / `--host <ip>` | Défaut : 8787 / 127.0.0.1 (`0.0.0.0` pour le LAN) |
| `--ollama <url>` | Défaut : `http://127.0.0.1:11434` |
| `--config <fichier>` | Défaut : `pochat.config.json` à côté du script |

## Sécurité — à lire avant de brancher des MCP

- Un serveur MCP stdio **exécute une commande sur la machine** avec les droits de l'utilisateur : n'ajoutez que des serveurs de confiance (officiels, audités, ou internes).
- Le LLM local décide seul d'appeler les tools : privilégiez des serveurs **en lecture seule** pour un usage PO/métier, et vérifiez la liste des tools affichée après connexion.
- Les tokens saisis (header Authorization) sont stockés en clair dans `pochat.config.json` : protégez ce fichier, ne le versionnez pas.
- En mode `--host 0.0.0.0`, toute personne du réseau accède au chat **et** aux réglages (donc peut ajouter des serveurs MCP qui exécutent des commandes sur la machine hôte) : réservez ce mode à un réseau interne de confiance.

## Limitations connues (v2)

- Pas d'OAuth natif pour les MCP distants (contournement : `mcp-remote`, voir plus haut).
- Ressources et prompts MCP non exposés (tools uniquement).
- La qualité des décisions d'appel d'outils dépend du modèle local : un 8B se débrouille bien avec quelques serveurs, moins bien avec 15 serveurs et 200 tools — restez sélectif.
