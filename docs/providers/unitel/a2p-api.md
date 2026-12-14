# Unitel A2P SMS API — transcription

Transcription of `documentacao_api_sms_a2p.pdf` ("API SMS A2P", 4 pages), received from
Unitel on 2026-12-14. The text, field names and examples are kept exactly as in the
original, including its spelling (`Autorization`, `Examplo`, `successfull`, `Issuying`):
the field names must be sent as written. Our reading of it and the open questions are in
[review.md](review.md). Put the original PDF next to this file when possible.

---

## Descrição

API para envio de sms que permite que aplicações de terceiros integrem funcionalidades de
envio de mensagens de texto (SMS) de forma rápida, segura e escalável.

## Base URL

A base URL para request do API é:

`http://esb.uniteltmais.cv:80/smsa2pEmpresarial`

## Endpoints

### `POST /send_sms`

Envio do sms

#### Parametros

- `OperationRequest` Objeto principal da requisição.
  - `RequestHeader` Informações de autenticação e contexto da requisição.
    - `User.UserID` (string): Identificador único do utilizador da API.
    - `RemoteHost.RemoteIP` (string): Endereço IP do cliente que está a fazer a chamada.
    - `Autorization.UserName` (string): Nome de utilizador da aplicação.
    - `Autorization.CanalCode` (string): Código do canal de comunicação autorizado.
    - `Autorization.RolesName` (string): Nome da função ou perfil autorizado.
    - `Autorization.Password` (string): palavra-passe da aplicação (confidencial).
    - `Token.TokenID` (string): Token de acesso para validação da sessão/autorização.
  - `RequestBody` Informações da mensagem SMS a ser enviada.
    - `SMSA2P.SerialNo` Número de série ou identificador único da transação/envio.
    - `SMSA2P.Msisdn` Número de telefone do destinatário com o código do país.
    - `SMSA2P.Txt` Conteúdo da mensagem SMS.
    - `SMSA2P.ClientID` Identificador do cliente que faz o envio.

#### Response

Devolve um objeto JSON com as seguintes propriedades:

- `ResponseHeader` Objeto principal da resposta.
  - `ResponseCode` Codigo da resposta.
  - `ResponseDesc` Descrição da resposta.
- `ResponseBody` Informações da mensagem SMS enviada.
  - `Msisdn` Número de telefone do destinatário com o código do país.
  - `SerialNo` Número de série ou identificador único da transação/envio.

#### Examplo

Request:

```text
POST /send_sms
{
  "OperationRequest": {
    "RequestHeader": {
      "User": {
        "UserID": {{user_id}}
      },
      "RemoteHost": {
        "RemoteIP": {{ip}}
      },
      "Autorization": {
        "UserName": {{user_name}},
        "CanalCode": {{canal_code}},
        "RolesName": {{canal_name}},
        "Password": {{password}}
      },
      "Token": {
        "TokenID": {{token}}
      }
    },
    "RequestBody": {
      "SMSA2P": {
        "SerialNo": {{serial_no}},
        "Msisdn": {{number}},
        "Txt": "texte envio sms a2p",
        "ClientID": {{client_id}}
      }
    }
  }
}
```

Response:

```json
[
  {
    "ResponseHeader": {
      "ResponseCode": 1,
      "ResponseDesc": "Operation successfull"
    },
    "ResponseBody": {
      "Msisdn": 2389100140,
      "SerialNo": 12345678821
    }
  }
]
```

## Erros

Esta API utiliza os seguintes códigos de erro:

- `400 Bad Request`: O pedido foi malformado ou faltam parâmetros necessários.
- `401 Unauthorized`: A chave API fornecida era inválida ou estava em falta.
- `404 Not Found`: O recurso solicitado não foi encontrado.
- `500 Internal Server Error`: Ocorreu um erro inesperado no servidor.

ResponseCode

- `-2`: Provided token does not match existing clientID.
- `-100`: Issuying IP rejected.
