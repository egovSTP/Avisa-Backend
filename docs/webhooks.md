# Webhooks de estado do Avisa

Guia para as equipas dos sistemas do Estado que enviam notificações pelo Avisa e querem saber,
sem perguntar, o que aconteceu a cada uma.

Sempre que uma entrega muda de estado, o Avisa faz um `POST` para o endereço de retorno do seu
sistema. Cada pedido é assinado com um segredo que só o Avisa e o seu sistema conhecem.

## Quando recebe um webhook

Cada notificação tem uma entrega por canal (`sms`, `email`, `inapp`). Cada entrega passa por:

```
queued → sent → delivered
            ↘ failed
```

- `sent`: a operadora ou o servidor de email aceitou a mensagem. Ainda não é prova de que
  chegou.
- `delivered`: o fornecedor confirmou a entrega.
- `failed`: a mensagem não foi entregue; `errorCode` diz porquê.

Uma exceção: depois de uma avaria do fornecedor, o INIC pode repetir entregas `failed` que o
fornecedor nunca recebeu. A entrega volta a `queued` e recebe um webhook com `status`
`queued` e `previousStatus` `failed`; seguem-se os webhooks normais (`sent`, ...). Nunca se
repete uma entrega que o fornecedor possa já ter enviado.

Recebe um webhook por cada mudança: por exemplo `sent` e, mais tarde, `delivered`. O estado
inicial `queued` não gera webhook (já vem na resposta 202 do `POST /notifications`).

Nem todos os canais confirmam a entrega: uma SMS pode ficar em `sent` se a operadora não enviar
a confirmação.

O email também fica em `sent`: o servidor de email não confirma a entrega. Passa a `failed` se a
mensagem for devolvida (bounce), com `errorCode` `BOUNCE_<estado>`, por exemplo `BOUNCE_5.1.1`
(a caixa de correio não existe). Um endereço com devoluções definitivas fica suprimido: um pedido
seguinte para ele é aceite (202), mas o canal email falha logo, com `errorCode`
`EMAIL_SUPPRESSED`, e recebe o webhook dessa falha.

## Para onde vai

Para o `callbackUrl` indicado no pedido `POST /notifications`, se o indicou; senão, para o
endereço de webhook do seu sistema, registado pelo INIC. Sem nenhum dos dois, não há webhook.

Regras do endereço:

- Em produção, só `https`.
- Não pode apontar para endereços privados, de loopback ou link-local (por exemplo `10.x.x.x`,
  `192.168.x.x`, `127.0.0.1`), salvo se o INIC o tiver autorizado para um sistema interno.
- O Avisa não segue redirecionamentos: responda no próprio endereço.

## O pedido

```http
POST /avisa/estado HTTP/1.1
Content-Type: application/json; charset=utf-8
User-Agent: Avisa-Webhooks/1.0
Avisa-Event-Id: 0193b8a4-6f2e-7c1a-9d3e-5a4b3c2d1e0f
Avisa-Signature: t=1765707600,v1=5f0c...e91a

{
  "notificationId": "0193b8a4-1c2d-7e3f-8a9b-0c1d2e3f4a5b",
  "reference": "GP-2026-0042",
  "channel": "sms",
  "status": "delivered",
  "previousStatus": "sent",
  "at": "2026-12-14T10:20:00.000Z",
  "parts": 1
}
```

| Campo            | Significado                                                                          |
| ---------------- | ------------------------------------------------------------------------------------ |
| `notificationId` | O identificador devolvido pelo `POST /notifications`.                                |
| `reference`      | A sua referência, se a enviou no pedido; senão `null`.                               |
| `channel`        | `sms`, `email` ou `inapp`.                                                           |
| `status`         | O novo estado: `sent`, `delivered` ou `failed` (`queued` só numa repetição).         |
| `previousStatus` | O estado anterior.                                                                   |
| `at`             | Quando aconteceu (UTC, ISO 8601), pelo relógio do fornecedor quando o indica.        |
| `errorCode`      | Só em `failed`: o motivo, por exemplo `UNITEL_INVALID_NUMBER`.                       |
| `parts`          | Só em `sms`, quando conhecido: quantas partes a SMS ocupou (é o que conta no custo). |

O webhook nunca leva o texto da mensagem nem o destinatário. Se precisar deles, use o
`notificationId` ou a sua `reference` para os encontrar no seu sistema.

## Verificar a assinatura

Verifique sempre a assinatura antes de confiar no pedido: sem ela, qualquer um poderia fingir um
estado `delivered`.

`Avisa-Signature` tem o instante do envio (`t`, segundos Unix) e uma ou mais assinaturas `v1`.
Cada `v1` é o HMAC-SHA256, em hexadecimal, do texto `<t>.<corpo>` com um segredo do seu
sistema. Durante a troca de segredo vêm duas `v1`, uma por segredo: aceite o pedido se uma
delas corresponder.

1. Leia o corpo **tal como chegou** (bytes), antes de o converter em JSON.
2. Recuse se `t` tiver mais de 5 minutos de diferença do seu relógio (impede repetir um pedido
   antigo).
3. Calcule o HMAC com o seu segredo e compare-o com cada `v1` em tempo constante.

Exemplo em Node.js (Express):

```js
import crypto from 'node:crypto';
import express from 'express';

const SECRET = process.env.AVISA_WEBHOOK_SECRET; // whsec_...
const TOLERANCE_SECONDS = 300;

function avisaSignatureIsValid(header, rawBody, secret) {
  let timestamp;
  const signatures = [];
  for (const part of (header ?? '').split(',')) {
    const [name, value] = part.trim().split('=', 2);
    if (name === 't' && /^\d+$/.test(value ?? '')) timestamp = Number(value);
    if (name === 'v1' && value) signatures.push(value);
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > TOLERANCE_SECONDS) return false;

  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  return signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

const app = express();

app.post('/avisa/estado', express.raw({ type: 'application/json' }), (req, res) => {
  const rawBody = req.body.toString('utf8');
  if (!avisaSignatureIsValid(req.get('Avisa-Signature'), rawBody, SECRET)) {
    return res.status(401).end();
  }
  const eventId = req.get('Avisa-Event-Id');
  const event = JSON.parse(rawBody);
  // Guarde o estado e responda logo; o trabalho demorado faz-se depois.
  // Ignore um eventId que já tenha tratado (ver «Repetições»).
  res.status(204).end();
});
```

## Responder

- Responda com um código `2xx` em menos de 10 segundos. Qualquer outro código, um
  redirecionamento, um erro de ligação ou a falta de resposta contam como falha.
- O corpo da resposta é ignorado.
- Guarde o evento e responda; o processamento demorado deve ser feito depois, fora do pedido.

## Repetições e ordem

- Se a chamada falhar, o Avisa repete com espera crescente (a partir de 30 segundos, até 1
  hora entre tentativas), até 10 tentativas ou 24 horas. Depois desiste desse webhook.
- Uma repetição traz o mesmo `Avisa-Event-Id`. Pode receber o mesmo evento mais de uma vez:
  guarde os `Avisa-Event-Id` já tratados e ignore os repetidos.
- Os eventos de uma notificação chegam **por ordem**: o seguinte só é enviado depois de o
  anterior ter sido aceite ou abandonado. Enquanto o seu sistema falhar um evento, os seguintes
  dessa notificação esperam. Notificações diferentes não esperam umas pelas outras.

## O segredo

- É emitido pelo INIC para cada sistema (formato `whsec_...`) e entregue por um canal seguro.
  O Avisa não o volta a mostrar: guarde-o num cofre, nunca no código.
- Para o trocar, peça ao INIC um segredo novo. O antigo continua a assinar durante um período de
  transição (24 horas por omissão), em que cada webhook vem assinado com os dois. Atualize o seu
  sistema dentro desse prazo.
- Se o segredo for exposto, peça a revogação imediata.
