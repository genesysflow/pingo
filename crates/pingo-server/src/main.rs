//! Pingo's data, auth, storage, and media admission backend.
//!
//! ```sh
//! cargo run -p pingo-server -- serve --dev --http 127.0.0.1:8090 --codegen-out apps/web/src/lib/rxferrix
//! ```
//! Configure the shared media key in RxFerrix Environment (read through `ctx.env`):
//! `cargo run -p pingo-server -- env set PINGO_MEDIA_SECRET` (reads the value from stdin).

mod access;
mod boards;
mod dev;
mod dms;
mod files;
mod inbox;
mod invites;
mod mail;
mod media;
mod messages;
mod meta;
mod migrations;
mod model;
mod presence;
mod profiles;
mod rank;
mod reactions;
mod refs;
mod rooms;
mod spaces;
#[cfg(feature = "work-spike")]
mod spike_board;
#[cfg(feature = "work-spike")]
mod spike_docs;
mod tasks;
#[cfg(test)]
mod tests;
mod typing;
mod views;
mod voice;

use rxferrix::RxFerrix;
use rxferrix::auth::{AuthConfig, Discord, GitHub, Google};

fn mount_media(app: RxFerrix) -> rxferrix::Result<RxFerrix> {
    let media = media::Media::from_env()?;
    let routes = media.clone().router().merge(meta::router());
    #[cfg(feature = "work-spike")]
    let app = spike_docs::mount(app, routes);
    #[cfg(not(feature = "work-spike"))]
    let app = app.app_routes(routes);
    Ok(app.on_start(move |app| async move { media.start(app).await }))
}

fn main() -> rxferrix::Result<()> {
    if let Err(message) = mail::prepare_env() {
        eprintln!("error: {message}");
        std::process::exit(2);
    }
    // RxFerrix has no codegen builder option; use the UI target when --dev omits an explicit override.
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--dev")
        && !args
            .iter()
            .any(|a| a == "--codegen-out" || a.starts_with("--codegen-out="))
        && std::env::var_os("RXFERRIX_CODEGEN_OUT").is_none()
    {
        rxferrix::codegen::write("apps/web/src/lib/rxferrix")?;
    }
    // A typo in the registration policy must not leave a server open.
    match access::check_process_env() {
        Err(message) => {
            eprintln!("error: {message}");
            std::process::exit(2);
        }
        Ok(policy)
            if policy.emails.is_some() && std::env::var_os("RXFERRIX_SMTP_URL").is_none() =>
        {
            eprintln!(
                "warning: PINGO_ALLOWED_EMAILS needs confirmed addresses, which needs email. Set RXFERRIX_SMTP_URL \
                 (or SMTP in the dashboard), or people can only get in with GitHub/Google/Discord sign-in."
            );
        }
        Ok(_) => {}
    }
    // Pending data migrations (`migrations.rs`) run in the background after startup unless the operator
    // says otherwise; without them, existing spaces couldn't use tasks.
    if std::env::var_os("RXFERRIX_MIGRATE").is_none() {
        // SAFETY: still single-threaded; nothing else reads or writes the environment yet.
        unsafe { std::env::set_var("RXFERRIX_MIGRATE", "true") };
    }
    let auth = AuthConfig::password()
        .magic_link()
        .oauth(GitHub::from_env())
        .oauth(Google::from_env())
        .oauth(Discord::from_env())
        .before_sign_up(access::before_sign_up)
        // The web app is served from the same origin in production, so the public URL is the
        // redirect target unless the UI runs elsewhere (the Vite dev server).
        .redirect_url(
            ["PINGO_APP_URL", "RXFERRIX_PUBLIC_URL"]
                .into_iter()
                .find_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
                .unwrap_or_else(|| "http://localhost:5173".into()),
        )
        .dev_mailer(dev::inbox());
    let mut app = RxFerrix::new()
        .auth(auth)
        .guard(access::guard)
        .cron::<typing::prune>("prune-typing", "0 0 * * * *", ())
        .cron::<presence::prune>("prune-presence", "0 0 * * * *", ())
        .cron::<voice::prune>("prune-voice", "0 0 * * * *", ());
    if let Some(dir) = std::env::var_os("PINGO_WEB_DIR").filter(|d| !d.is_empty()) {
        app = app.static_dir(dir);
    }
    mount_media(app)?.run()
}
