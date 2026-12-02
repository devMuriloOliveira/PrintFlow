# Agent: runtime e dados locais

## Execução local

O runtime instalado é C#/.NET 8. Node permanece no repositório para testes de paridade, ferramentas de suporte e runtime de referência; ele não é incluído no pacote Windows atual.

No CMD, a partir de `Agent`:

```bat
npm.cmd ci
set FILA_AGENT_ENVIRONMENT=DEVELOPMENT
set FILA_AGENT_API_URL=http://localhost:3333
set FILA_AGENT_DATA_DIR=%LOCALAPPDATA%\FilaAgent-Teste
npm.cmd run start
```

O mock Bambu pode ser habilitado com `FILA_AGENT_DEV_MOCK_BAMBU=true`. O endpoint local de saúde é `http://127.0.0.1:17873/healthz`; ele não comprova heartbeat recebido pelo Backend nem operação em hardware.

## Dados locais

O diretório ativo é `%APPDATA%\Fila Agent` em instalações novas, ou `%APPDATA%\PrintFlow Agent` durante compatibilidade legada. `FILA_AGENT_DATA_DIR` tem precedência e `PRINTFLOW_AGENT_DATA_DIR` é alias legado.

Arquivos principais:

- `agent.json`: credencial de pareamento protegida por DPAPI;
- `printer-credentials.json`: credenciais locais de impressoras protegidas;
- `agent-operations.sqlite`: comandos, confirmações, outbox e estado local;
- `cache/files` e `cache/gcode`: arquivos temporários;
- `logs`: registros locais;
- `diagnostics.token`: token temporário protegido para diagnóstico local.

Esses arquivos podem conter credenciais, histórico operacional ou identificadores privados. Não devem entrar no Git, em anexos ou em screenshots. O pacote de suporte deve ser gerado pelo helper existente, que remove credenciais e recusa sobrescrever um arquivo existente.

## Impressoras e slicing

Há adapters para Bambu Lab, Marlin/USB, OctoPrint, Moonraker/Klipper e PrusaLink. O slicing com Orca é local, valida o modelo e o perfil antes de gerar o arquivo; o resultado não inicia uma impressão por si só. Bambu e Marlin/mock têm maior cobertura local, enquanto hardware real e versões reais de APIs ainda exigem validação específica.

## Diagnóstico e retomada do acompanhamento — 2026-11-30

O diagnóstico local protegido apresenta contagens separadas de conclusões, eventos e métricas pendentes, além de monitores de produção ativos e salvos. Esses números não identificam impressoras nem explicam, por si só, a causa de uma falha. A mensagem de comando interrompido por reinício orienta conferir a impressora antes de uma nova tentativa; o comando continua sem repetição automática.

Quando o monitor de uma impressão salva esgota seu ciclo de consultas ou encontra uma exceção, ele aguarda 30 segundos e retoma o acompanhamento enquanto a sessão permanecer ativa. A mudança não reenvia o comando de início. Os testes usam uma impressora HTTP e API simuladas; não comprovam o estado de uma impressora física após queda ou reinício.

Verificações: `dotnet run --no-restore --project Agent\windows-runtime-tests\FilaAgent.Runtime.ContractTests.csproj` passou 236 contratos, incluindo retomada após esgotar consultas, conclusão simulada e DPAPI com dados sintéticos. `npm.cmd --prefix Agent test` passou 173 testes do runtime de referência e contratos de pacote. Não foram realizados teste em hardware, reinício real do Windows, inspeção da interface ou validação no Backend hospedado. A mudança não altera esquema, dados de produção, instalação existente ou release; para disponibilizá-la é necessário empacotar e publicar o Agent em tarefa autorizada. A reversão consiste em retornar à versão anterior do runtime.

## Logs do host Windows — 2026-11-30

O host grava `logs/host.log` junto à pasta da instalação, com marcação UTC e categoria `host` ou `runtime`. Antes de ultrapassar 5 MiB, o arquivo é rotacionado em até três arquivos numerados; a rotação substitui o arquivo numerado mais antigo. Um log anterior já maior que o limite é preservado como arquivo rotacionado até sua substituição pelas rotações seguintes. A escrita é serializada dentro do processo. Quando não consegue gravar, o host sinaliza uma falha para apresentação na bandeja, sem interromper o runtime, e volta a sinalizar se uma gravação posterior tiver sucesso e uma nova falha ocorrer.

Os pontos revisados deixaram de registrar mensagens variáveis de exceções e o nome da máquina, mantendo o tipo da falha. Identificadores de produção ainda podem aparecer; isso não é sanitização completa de logs antigos ou de todas as possíveis mensagens futuras. Logs brutos continuam sensíveis e não integram o pacote de suporte sanitizado.

Verificações: `dotnet run --no-restore --project Agent\windows-runtime-tests\FilaAgent.Runtime.ContractTests.csproj` passou 270 verificações, incluindo gravação, rotação e falha de escrita em diretório isolado; `dotnet build Agent\windows-host\FilaAgent.csproj --configuration Release --no-restore` passou sem avisos ou erros; `npm.cmd --prefix Agent test` passou 173 testes. O aviso visual da bandeja e falhas reais de disco ou permissão não foram exercitados em uma instalação interativa. A revisão independente foi solicitada, mas o especialista não teve acesso ao repositório. Nenhum log existente foi lido, apagado ou modificado nesta tarefa; nenhuma instalação ou release foi publicada. Em execução futura, a retenção substituirá o arquivo rotacionado mais antigo. Reversão: retornar à versão anterior do host e runtime.
