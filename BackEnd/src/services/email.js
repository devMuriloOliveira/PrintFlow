import { env } from '../config/env.js'

export const isEmailDeliveryConfigured = () => Boolean(env.resendApiKey && env.emailFrom && env.appPublicUrl)

export const sendAuthEmail = async ({ email, subject, text }) => {
  if (!isEmailDeliveryConfigured()) throw new Error('Envio de e-mails de autenticacao nao configurado.')
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.emailFrom, to: [email], subject, text }),
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) throw new Error('Email delivery failed')
  } catch {
    throw new Error('Nao foi possivel enviar o e-mail de autenticacao.')
  }
}

export const sendInvitationEmail = async ({ email, invitationUrl, role }) => {
  if (!env.resendApiKey || !env.emailFrom || !env.appPublicUrl) {
    throw new Error('Envio de convites nao configurado.')
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.resendApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.emailFrom,
      to: [email],
      subject: 'Convite para acessar o Filamind',
      text: `Voce foi convidado como ${role}. Defina sua senha em ate 48 horas: ${invitationUrl}`
    })
  })

  if (!response.ok) throw new Error('Nao foi possivel enviar o convite por e-mail.')
}

export const sendSupportRequestEmails = async ({ requesterEmail, protocolNumber, subject, requestKind }) => {
  if (!env.resendApiKey || !env.emailFrom) return []
  const send = async (to, emailSubject, text) => {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.emailFrom, to: [to], subject: emailSubject, text }),
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) throw new Error(`Falha ao enviar e-mail de suporte (${response.status}).`)
  }
  const deliveries = []
  if (requesterEmail) deliveries.push(send(requesterEmail, `Filamind: solicitação recebida #${protocolNumber}`, `Recebemos sua solicitação "${subject}".\n\nProtocolo: ${protocolNumber}\n\nNossa equipe entrará em contato por este e-mail. Guarde o protocolo para acompanhamento.`))
  if (env.supportInboxEmail) deliveries.push(send(env.supportInboxEmail, `Novo chamado Filamind #${protocolNumber}`, `Um novo chamado${requestKind === 'privacy' ? ' de privacidade' : ''} foi aberto.\n\nProtocolo: ${protocolNumber}\n\nAcesse a fila Suporte no painel administrativo para assumir o atendimento.`))
  return Promise.allSettled(deliveries)
}
