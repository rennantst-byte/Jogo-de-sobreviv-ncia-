# Refúgio Z

Jogo 3D de sobrevivência zumbi para jogar no navegador, no celular ou no computador.

| Pasta | O que tem |
| --- | --- |
| `public/` | o jogo: a página, os ícones e as letras |
| `src/servidor.js` | o servidor do modo online: contas, ataques, honras, lojas, mensagens e uniões |
| `wrangler.jsonc` | a configuração do Cloudflare |

## Como colocar no ar

1. No painel do Cloudflare, abra **Workers & Pages** e toque em **Create application**.
2. Escolha **GitHub** e selecione este repositório.
3. Em nome do projeto, escreva `refugio-z`. Deixe o resto como está.
4. Toque em **Save and Deploy**.

Depois disso, cada mudança enviada para a branch `main` entra no ar sozinha.

O jogo e o servidor ficam no mesmo endereço: a página na raiz e o modo online em `/api`.
Os dados dos jogadores ficam no Cloudflare, no objeto `Mundo`, e não neste repositório.
