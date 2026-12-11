"use server";

import nodemailer from "nodemailer";
import { render } from "@react-email/render";
import { DocumentInviteEmail } from "@/emails/document-invite";
import React from "react";

const getTransporter = () => {
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_APP_PASSWORD,
    },
  });
};

// Existing registered-user invitation email.
export async function sendInviteEmails(
  documentId: string,
  emails: string[],
  role: string,
  inviterName: string,
  inviterEmail: string,
  documentTitle: string = "Shared Document"
) {
  try {
    const appUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      "https://document-editor-nine.vercel.app";

    const documentLink = `${appUrl}/documents/${documentId}`;
    const transporter = getTransporter();

    await Promise.all(
      emails.map(async (email) => {
        const emailHtml = await render(
          React.createElement(DocumentInviteEmail, {
            inviterName,
            documentTitle,
            documentLink,
            role,
          })
        );

        await transporter.sendMail({
          from: `"${inviterName} (via AppName)" <${process.env.EMAIL_USER}>`,
          replyTo: inviterEmail,
          to: email,
          subject: `${inviterName} invited you to edit "${documentTitle}"`,
          html: emailHtml,
        });
      })
    );

    return { success: true };
  } catch (error) {
    console.error("Failed to send registered-user invitation:", error);
    return { success: false, error };
  }
}

// New invitation email for users who haven't registered.
export async function sendRegistrationInviteEmail(
  email: string,
  invitationLink: string,
  role: string,
  inviterName: string,
  inviterEmail: string,
  documentTitle: string = "Shared Document"
) {
  try {
    const transporter = getTransporter();

    const emailHtml = await render(
      React.createElement(DocumentInviteEmail, {
        inviterName,
        documentTitle,
        documentLink: invitationLink,
        role,
        isRegistrationInvite: true,
      })
    );

    await transporter.sendMail({
      from: `"${inviterName} (via AppName)" <${process.env.EMAIL_USER}>`,
      replyTo: inviterEmail,
      to: email,
      subject: `${inviterName} invited you to collaborate on "${documentTitle}"`,
      html: emailHtml,
    });

    return { success: true };
  } catch (error) {
    console.error("Failed to send registration invitation:", error);
    return { success: false, error };
  }
}
