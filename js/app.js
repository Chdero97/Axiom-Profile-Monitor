const STORAGE_KEY = "hornosControlPerfiles";

const SUPABASE_CONFIG = window.PPMS_SUPABASE_CONFIG;
if (!SUPABASE_CONFIG?.url || !SUPABASE_CONFIG?.anonKey || SUPABASE_CONFIG.url.includes("TU_PROYECTO")) {
    throw new Error("Falta configurar la URL y la clave pública de Supabase.");
}
const supabase = window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey);

const ROLE_PERMISSIONS = {
    admin: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true },
    nivel1: { canAddHorno: true, canAddPerfil: true, canDelete: false, canManagePerfiladoras: true },
    nivel2: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true },
    nivel3: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true },
    nivel4: { canAddHorno: true, canAddPerfil: true, canDelete: true, canManagePerfiladoras: true }
};

const ROLE_LABELS = {
    admin: "Administrador",
    nivel1: "Técnico",
    nivel2: "Supervisor",
    nivel3: "Ingeniero",
    nivel4: "Nivel 4"
};

let hornos = [];
let eliminados = [];
let perfiladoras = [];
let currentUser = null;
let stateRevision = 0;
let saveInProgress = false;

function getCurrentUser() {
    return currentUser.user;
}

function getCurrentUserObject() {
    return currentUser;
}

function currentUserRole() {
    return getCurrentUserObject().role;
}

function hasPermission(permission) {
    const role = currentUserRole();
    return ROLE_PERMISSIONS[role]?.[permission] || false;
}

function mostrarInicioSesion() {
    document.getElementById("loginView").classList.remove("hidden");
    document.getElementById("appView").classList.add("hidden");
    document.getElementById("loginError").textContent = "";
    document.getElementById("username").focus();
}

async function iniciarAplicacionAutenticada() {
    await cargarHornos();
    render();
    document.getElementById("loginView").classList.add("hidden");
    document.getElementById("appView").classList.remove("hidden");
    document.getElementById("cloudStatus").textContent = `Supabase · ${getCurrentUser()}`;
    configurarNavegacion();
    configurarAdministracionUsuarios();
}

async function cerrarSesion() {
    try {
        const { error } = await supabase.auth.signOut({ scope: "local" });
        if (error && !/session.*missing/i.test(error.message || "") && error.message !== "Auth session missing!") {
            console.error("No se pudo cerrar la sesión:", error);
            alert(error.message);
        }
    } catch (error) {
        if (!/session.*missing/i.test(error?.message || "")) {
            console.error("No se pudo cerrar la sesión:", error);
        }
    }
    currentUser = null;
    hornos = [];
    eliminados = [];
    perfiladoras = [];
    mostrarInicioSesion();
}

function validarNoVacio(valor, mensaje) {
    if (!valor || !valor.trim()) {
        alert(mensaje);
        return false;
    }
    return true;
}

function pedirMotivo(tipo) {
    const motivo = prompt(`Escribe el motivo por el que se borra este ${tipo}:`);

    if (motivo === null) return null;

    const texto = motivo.trim();

    if (!texto) {
        alert("Debes escribir un motivo antes de borrar.");
        return null;
    }

    return texto;
}

function getUsuarioActual() {
    return getCurrentUser() || "Sin usuario";
}

function limpiarCredencialesLocales() {
    try {
        localStorage.removeItem("hornosUsers");
        localStorage.removeItem("hornosSessionUser");
    } catch (error) {
        console.error("No se pudieron quitar las credenciales guardadas por la versión anterior:", error);
    }
}

function nuevoId() {
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function cargarHornos() {
    const { data, error } = await supabase
        .from("app_state")
        .select("state_json,revision")
        .eq("id", 1)
        .single();
    if (error) throw error;
    const stored = data.state_json;
    if (
        !stored ||
        !Array.isArray(stored.hornos) ||
        !Array.isArray(stored.eliminados) ||
        !Array.isArray(stored.perfiladoras) ||
        !Number.isSafeInteger(data.revision) ||
        data.revision < 1
    ) {
        throw new Error("Los datos guardados en Supabase tienen un formato no válido. No se modificaron.");
    }

    hornos = stored.hornos;
    eliminados = stored.eliminados;
    perfiladoras = stored.perfiladoras;
    stateRevision = data.revision;
}

async function guardarPdfLocal(file) {
    const pdfId = crypto.randomUUID();
    const storagePath = `${pdfId}/${file.name}`;
    const { error: uploadError } = await supabase.storage
        .from("ppms-pdfs")
        .upload(storagePath, file, { contentType: "application/pdf", upsert: false });
    if (uploadError) throw uploadError;

    const { error: insertError } = await supabase.from("pdfs").insert({
        id: pdfId,
        filename: file.name,
        storage_path: storagePath,
        created_by: (await supabase.auth.getUser()).data.user?.id
    });
    if (insertError) {
        await supabase.storage.from("ppms-pdfs").remove([storagePath]);
        throw insertError;
    }
    return pdfId;
}

async function obtenerPdfLocal(pdfId) {
    const { data, error } = await supabase
        .from("pdfs")
        .select("storage_path")
        .eq("id", pdfId)
        .single();
    if (error) throw error;
    const { data: file, error: downloadError } = await supabase.storage
        .from("ppms-pdfs")
        .download(data.storage_path);
    if (downloadError) throw downloadError;
    return file;
}

async function guardarHornos() {
    if (saveInProgress) {
        alert("Hay otra operación de guardado en curso. Espera a que termine.");
        return false;
    }
    saveInProgress = true;
    try {
        const { data, error } = await supabase
            .from("app_state")
            .update({
                state_json: { hornos, eliminados, perfiladoras },
                revision: stateRevision + 1
            })
            .eq("id", 1)
            .eq("revision", stateRevision)
            .select("revision")
            .maybeSingle();
        if (error) throw error;
        if (!data) {
            const conflict = new Error("Los datos cambiaron en otro navegador. Recarga antes de guardar.");
            conflict.status = 409;
            throw conflict;
        }
        stateRevision = data.revision;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ hornos, eliminados, perfiladoras }));
        } catch (error) {
            console.error("Supabase guardó los datos, pero no se pudo actualizar la copia local:", error);
            alert("Los datos se guardaron en Supabase, pero no se pudo actualizar la copia local de este navegador.");
        }
        return true;
    } catch (error) {
        console.error("No se pudo guardar la información en Supabase:", error);
        alert(`No se pudo guardar en Supabase: ${error.message}`);
        if (error.status === 409) window.setTimeout(() => window.location.reload(), 0);
        return false;
    } finally {
        saveInProgress = false;
    }
}

function ciclosDisponibles(perfiladora) {
    return Math.max(0, Number(perfiladora.ciclosPermitidos) - Number(perfiladora.ciclosUsados || 0));
}

function obtenerPerfiladorasDisponibles() {
    return perfiladoras.filter((perfiladora) => ciclosDisponibles(perfiladora) > 0);
}

function escaparHTML(valor) {
    return String(valor ?? "").replace(/[&<>"']/g, (caracter) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[caracter]);
}

function toggleAltaPerfiladora() {
    if (!hasPermission("canManagePerfiladoras")) {
        alert("Solo el nivel Supervisor o superior puede administrar perfiladoras.");
        return;
    }
    document.getElementById("altaPerfiladora").classList.toggle("hidden");
}

async function guardarPerfiladora() {
    if (!hasPermission("canManagePerfiladoras")) {
        alert("Solo el nivel Supervisor o superior puede administrar perfiladoras.");
        return;
    }

    const modelo = document.getElementById("perfiladoraModelo").value.trim();
    const folioScrap = document.getElementById("perfiladoraFolioScrap").value.trim();
    const serie = document.getElementById("perfiladoraSerie").value.trim();
    const ciclosPermitidos = Number(document.getElementById("perfiladoraCiclosPermitidos").value);

    if (!validarNoVacio(modelo, "Debes escribir el modelo de la perfiladora.")) return;
    if (!validarNoVacio(folioScrap, "Debes escribir el folio de Scrap.")) return;
    if (!validarNoVacio(serie, "Debes escribir el número de serie.")) return;
    if (!Number.isSafeInteger(ciclosPermitidos) || ciclosPermitidos < 1) {
        alert("La cantidad de ciclos permitidos debe ser un número entero mayor que cero.");
        return;
    }
    if (perfiladoras.some((item) => item.serie.toLowerCase() === serie.toLowerCase())) {
        alert("Ya existe una perfiladora registrada con ese número de serie.");
        return;
    }

    const nuevaPerfiladora = {
        id: nuevoId(),
        modelo,
        folioScrap,
        serie,
        ciclosPermitidos,
        ciclosUsados: 0
    };
    perfiladoras.push(nuevaPerfiladora);

    if (!await guardarHornos()) {
        perfiladoras.pop();
        return;
    }

    ["perfiladoraModelo", "perfiladoraFolioScrap", "perfiladoraSerie", "perfiladoraCiclosPermitidos"].forEach((id) => {
        document.getElementById(id).value = "";
    });
    renderPerfiladoras();
    alert("Perfiladora registrada correctamente.");
    cerrarAccion();
}

function renderPerfiladoras() {
    const contenedor = document.getElementById("perfiladoras");
    if (!contenedor) return;
    contenedor.innerHTML = "";

    if (!perfiladoras.length) {
        contenedor.innerHTML = '<p class="empty-state">Todavía no hay perfiladoras registradas.</p>';
        return;
    }

    const puedeAdministrar = hasPermission("canManagePerfiladoras");
    perfiladoras.forEach((perfiladora) => {
        const usados = Number(perfiladora.ciclosUsados || 0);
        const permitidos = Number(perfiladora.ciclosPermitidos || 0);
        const agotada = ciclosDisponibles(perfiladora) === 0;
        const estado = agotada ? "Límite alcanzado · fuera de uso" : `${ciclosDisponibles(perfiladora)} ciclos disponibles`;
        contenedor.innerHTML += `
            <article class="machine-card ${agotada ? "machine-card-disabled" : ""}">
                <div class="machine-card-heading">
                    <h3>${escaparHTML(perfiladora.modelo)}</h3>
                    <span class="cycle-status ${agotada ? "cycle-status-disabled" : ""}">${escaparHTML(estado)}</span>
                </div>
                <p><strong>Folio de Scrap:</strong> ${escaparHTML(perfiladora.folioScrap)}</p>
                <p><strong>Número de serie:</strong> ${escaparHTML(perfiladora.serie)}</p>
                <p><strong>Ciclos:</strong> ${usados} / ${permitidos}</p>
                <progress value="${Math.min(usados, permitidos)}" max="${permitidos || 1}"></progress>
                ${puedeAdministrar ? `<button type="button" class="button-danger" onclick="eliminarPerfiladora('${escaparHTML(perfiladora.id)}')">Eliminar perfiladora</button>` : ""}
            </article>
        `;
    });
}

async function eliminarPerfiladora(perfiladoraId) {
    if (!hasPermission("canManagePerfiladoras")) {
        alert("Solo el nivel Supervisor o superior puede administrar perfiladoras.");
        return;
    }

    const index = perfiladoras.findIndex((item) => item.id === perfiladoraId);
    if (index < 0) return;

    const perfiladora = perfiladoras[index];
    const confirmacion = confirm(
        `¿Eliminar la perfiladora ${perfiladora.modelo} (serie ${perfiladora.serie})? Se han usado ${Number(perfiladora.ciclosUsados || 0)} de ${perfiladora.ciclosPermitidos} ciclos. Los perfiles registrados conservarán sus datos históricos.`
    );
    if (!confirmacion) return;

    perfiladoras.splice(index, 1);
    if (!await guardarHornos()) {
        perfiladoras.splice(index, 0, perfiladora);
        return;
    }

    renderPerfiladoras();
}

async function abrirPdf(hornoIndex, perfilIndex) {
    const perfil = hornos[hornoIndex]?.perfiles[perfilIndex];

    if (!perfil || !perfil.pdfId) {
        return;
    }

    const pdfWindow = window.open("about:blank", "_blank");
    if (!pdfWindow) {
        alert("Permite las ventanas emergentes para abrir el PDF.");
        return;
    }

    try {
        const blob = await obtenerPdfLocal(perfil.pdfId);
        if (!blob) throw new Error("No se encontró el PDF en este navegador.");
        const url = URL.createObjectURL(blob);
        pdfWindow.location.href = url;
    } catch (error) {
        pdfWindow.close();
        console.error("No se pudo abrir el PDF local:", error);
        alert(`No se pudo abrir el PDF local: ${error.message}`);
    }
}

function toggleAlta() {
    if (!hasPermission("canAddHorno")) {
        alert("No tienes permiso para dar de alta hornos.");
        return;
    }

    alta.classList.toggle("hidden");
}

function color(daysLeft) {
    if (daysLeft === null || daysLeft === undefined) return "red";
    if (daysLeft > 10) return "green";
    if (daysLeft > 5) return "yellow";
    return "red";
}

function diasRestantes(expirationISO) {
    if (!expirationISO) return null;
    const msDay = 24 * 60 * 60 * 1000;
    return Math.ceil((new Date(expirationISO) - new Date()) / msDay);
}

async function guardarHorno() {
    if (!hasPermission("canAddHorno")) {
        alert("No tienes permiso para dar de alta hornos.");
        return;
    }

    const usuario = getUsuarioActual();

    if (!validarNoVacio(equipo.value, "Debes escribir el número de equipo.")) {
        equipo.focus();
        return;
    }

    if (!validarNoVacio(linea.value, "Debes escribir la línea.")) {
        linea.focus();
        return;
    }

    const nuevoHorno = {
        id: nuevoId(),
        equipo: equipo.value.trim(),
        tipo: tipo.value,
        linea: linea.value.trim(),
        usuario,
        perfiles: []
    };
    hornos.push(nuevoHorno);

    if (!await guardarHornos()) {
        hornos.pop();
        return;
    }

    equipo.value = "";
    linea.value = "";
    render();
    cerrarAccion();
}

function render() {
    const c = document.getElementById("hornos");
    const e = document.getElementById("eliminados");
    const permiteEliminar = hasPermission("canDelete");
    c.innerHTML = "";
    e.innerHTML = "";
    renderPerfiladoras();

    hornos.forEach((h, i) => {
        let indicador = '<div class="counter red">🔴 SIN PERFIL</div>';

        let perfilActual = "";
        if (h.perfiles.length) {
            const last = h.perfiles[h.perfiles.length - 1];
            perfilActual = `<p><strong>Perfil:</strong> ${escaparHTML(last.nombre || "Sin nombre")}</p>`;
            let daysLeft = null;
            if (last.expirationISO) {
                daysLeft = diasRestantes(last.expirationISO);
            } else if (last.fechaISO && last.validityDays) {
                const exp = new Date(new Date(last.fechaISO).getTime() + (last.validityDays || 15) * 24 * 60 * 60 * 1000).toISOString();
                daysLeft = diasRestantes(exp);
            }

            const label = daysLeft === null ? 'Sin información' : (daysLeft <= 0 ? 'Vencido' : `${daysLeft} días restantes`);

            indicador = `
                <div class="counter ${color(daysLeft)}">
                    ${label}
                </div>
            `;
        }

        c.innerHTML += `
            <div class="card">
                <h3>${escaparHTML(h.equipo)}</h3>
                <p>${escaparHTML(h.tipo)}</p>
                <p>${escaparHTML(h.linea)}</p>
                ${perfilActual}
                ${indicador}
                <button onclick="ver(${i})">Ver historial</button>
                ${permiteEliminar ? `<button onclick="borrarHorno(${i})">Borrar horno</button>` : ""}
            </div>
        `;
    });

    if (!eliminados.length) {
        e.innerHTML = "<p>No hay elementos eliminados.</p>";
        return;
    }

    eliminados.forEach((item) => {
        e.innerHTML += `
            <div class="deleted-item">
                <strong>${item.tipo === "horno" ? "Horno" : "Perfil"}:</strong>
                ${escaparHTML(item.nombre)}<br>
                <strong>Motivo:</strong> ${escaparHTML(item.motivo)}<br>
                <strong>Usuario:</strong> ${escaparHTML(item.usuario || "Sin usuario")}<br>
                <strong>Fecha:</strong> ${new Date(item.fechaEliminado).toLocaleString()}
            </div>
        `;
    });
}

let actual = 0;

function ver(i) {
    actual = i;
    home.classList.add("hidden");
    detalle.classList.remove("hidden");
    titulo.textContent = hornos[i].equipo;

    const h = document.getElementById("historial");
    h.innerHTML = "";
    const puedeAgregarPerfil = hasPermission("canAddPerfil");
    const puedeEliminar = hasPermission("canDelete");
    const botonNuevoPerfil = document.getElementById("nuevoPerfilBtn");
    botonNuevoPerfil.classList.toggle("hidden", !puedeAgregarPerfil);
    botonNuevoPerfil.disabled = obtenerPerfiladorasDisponibles().length === 0;
    botonNuevoPerfil.title = botonNuevoPerfil.disabled ? "No hay perfiladoras con ciclos disponibles." : "";
    document.getElementById("selectorPerfiladora").classList.add("hidden");

    hornos[i].perfiles.forEach((p, index) => {
        const pdfLink = p.pdfId
            ? `<button type="button" onclick="abrirPdf(${i}, ${index})">Abrir PDF</button>`
            : "";

        // Calculate days remaining for this profile
        let daysLeft = null;
        if (p.expirationISO) {
            daysLeft = diasRestantes(p.expirationISO);
        } else if (p.fechaISO && p.validityDays) {
            const exp = new Date(new Date(p.fechaISO).getTime() + (p.validityDays || 15) * 24 * 60 * 60 * 1000).toISOString();
            daysLeft = diasRestantes(exp);
        }

        const label = daysLeft === null ? 'Sin información' : (daysLeft <= 0 ? 'Vencido' : `${daysLeft} días restantes`);
        const badge = ` <span class="small-badge ${color(daysLeft)}">${label}</span>`;

        const datosPerfiladora = p.perfiladoraModelo
            ? `<small class="profile-machine-detail">Perfiladora: ${escaparHTML(p.perfiladoraModelo)} · Serie: ${escaparHTML(p.perfiladoraSerie)} · Scrap: ${escaparHTML(p.perfiladoraFolioScrap)}</small>`
            : '<small class="profile-machine-detail">Perfiladora: Sin dato (perfil histórico)</small>';

        h.innerHTML += `
            <tr>
                <td>${escaparHTML(p.fecha)}</td>
                <td>
                    <div>${escaparHTML(p.nombre)}${badge}</div>
                    ${datosPerfiladora}
                    ${pdfLink}
                    ${puedeEliminar ? `<button type="button" onclick="borrarPerfil(${i}, ${index})">Borrar perfil</button>` : ""}
                </td>
            </tr>
        `;
    });
}

async function borrarPerfil(hornoIndex, perfilIndex) {
    if (!hasPermission("canDelete")) {
        alert("No tienes permiso para eliminar perfiles.");
        return;
    }

    const perfil = hornos[hornoIndex]?.perfiles[perfilIndex];

    if (!perfil) return;

    const motivo = pedirMotivo("perfil");

    if (motivo === null) return;

    eliminados.push({
        tipo: "perfil",
        nombre: perfil.nombre,
        motivo,
        usuario: getUsuarioActual(),
        fechaEliminado: new Date().toISOString(),
        horno: hornos[hornoIndex].equipo
    });

    hornos[hornoIndex].perfiles.splice(perfilIndex, 1);
    if (!await guardarHornos()) {
        await cargarHornos();
        render();
        return;
    }
    ver(hornoIndex);
    render();
}

async function borrarHorno(hornoIndex) {
    if (!hasPermission("canDelete")) {
        alert("No tienes permiso para eliminar hornos.");
        return;
    }

    const horno = hornos[hornoIndex];

    if (!horno) return;

    const motivo = pedirMotivo("horno");

    if (motivo === null) return;

    eliminados.push({
        tipo: "horno",
        nombre: horno.equipo,
        motivo,
        usuario: getUsuarioActual(),
        fechaEliminado: new Date().toISOString(),
        linea: horno.linea,
        tipoHorno: horno.tipo
    });

    hornos.splice(hornoIndex, 1);
    if (!await guardarHornos()) {
        await cargarHornos();
        render();
        return;
    }
    render();
}

function volver() {
    cancelarSeleccionPerfiladora();
    detalle.classList.add("hidden");
    home.classList.remove("hidden");
    render();
}

function nuevoPerfil() {
    if (!hasPermission("canAddPerfil")) {
        alert("No tienes permiso para agregar perfiles.");
        return;
    }

    const disponibles = obtenerPerfiladorasDisponibles();
    if (!disponibles.length) {
        alert("No hay perfiladoras con ciclos disponibles. Registra una nueva o revisa el conteo de ciclos.");
        return;
    }

    const selector = document.getElementById("perfiladoraSeleccionada");
    selector.innerHTML = disponibles.map((perfiladora) => `
        <option value="${escaparHTML(perfiladora.id)}">
            ${escaparHTML(perfiladora.modelo)} · Serie ${escaparHTML(perfiladora.serie)} · ${ciclosDisponibles(perfiladora)} ciclos disponibles
        </option>
    `).join("");
    document.getElementById("selectorPerfiladora").classList.remove("hidden");
}

function cancelarSeleccionPerfiladora() {
    const selector = document.getElementById("selectorPerfiladora");
    if (selector) selector.classList.add("hidden");
}

function seleccionarPerfiladoraYSubir() {
    const hornoIndex = actual;
    const perfiladoraId = document.getElementById("perfiladoraSeleccionada").value;
    const perfiladora = perfiladoras.find((item) => item.id === perfiladoraId);
    if (!perfiladora || ciclosDisponibles(perfiladora) < 1) {
        alert("La perfiladora seleccionada ya no tiene ciclos disponibles. Elige otra.");
        ver(actual);
        return;
    }

    cancelarSeleccionPerfiladora();
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf";
    input.addEventListener("change", async (event) => {
        const file = event.target.files[0];
        if (!file) return;

        const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
        if (!isPdf) {
            alert("Selecciona un archivo PDF.");
            return;
        }

        try {
            const nombre = file.name.replace(/\.pdf$/i, "").trim();
            if (!validarNoVacio(nombre, "El nombre del perfil no puede quedar vacío.")) return;

            const perfiladoraActual = perfiladoras.find((item) => item.id === perfiladoraId);
            if (!perfiladoraActual || ciclosDisponibles(perfiladoraActual) < 1) {
                alert("La perfiladora alcanzó su límite de ciclos. El perfil no se registró.");
                ver(actual);
                return;
            }

            if (file.size > 15 * 1024 * 1024) {
                alert("El PDF no puede superar 15 MB.");
                return;
            }
            const pdfId = await guardarPdfLocal(file);
            const fechaISO = new Date().toISOString();
            const vigencia = 15;
            const expirationISO = new Date(Date.now() + vigencia * 24 * 60 * 60 * 1000).toISOString();
            const perfil = {
                nombre,
                pdfId,
                pdfName: file.name,
                usuario: getUsuarioActual(),
                fecha: new Date().toLocaleDateString(),
                fechaISO,
                validityDays: vigencia,
                expirationISO,
                perfiladoraId,
                perfiladoraModelo: perfiladoraActual.modelo,
                perfiladoraSerie: perfiladoraActual.serie,
                perfiladoraFolioScrap: perfiladoraActual.folioScrap
            };

            if (!hornos[hornoIndex]) {
                alert("El horno seleccionado ya no está disponible. El perfil no se registró.");
                return;
            }
            hornos[hornoIndex].perfiles.push(perfil);
            perfiladoraActual.ciclosUsados = Number(perfiladoraActual.ciclosUsados || 0) + 1;
            if (!await guardarHornos()) {
                hornos[hornoIndex].perfiles.pop();
                perfiladoraActual.ciclosUsados -= 1;
                return;
            }

            ver(hornoIndex);
            render();
        } catch (error) {
            console.error(error);
            alert(error.message || "No se pudo guardar el PDF.");
        }
    });
    input.click();
}

async function initializeApp() {
    try {
        limpiarCredencialesLocales();
        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        if (!sessionData.session) {
            mostrarInicioSesion();
            return;
        }
        const authUser = sessionData.session.user;
        const { data: profile, error: profileError } = await supabase
            .from("profiles")
            .select("username,role")
            .eq("id", authUser.id)
            .single();
        if (profileError) throw profileError;
        currentUser = {
            id: authUser.id,
            user: profile.username || authUser.email,
            role: profile.role,
            email: authUser.email
        };
        await iniciarAplicacionAutenticada();
    } catch (error) {
        console.error("No se pudo iniciar la aplicación:", error);
        alert(`No se pudo iniciar la aplicación: ${error.message}`);
    }
}

document.getElementById("loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorElement = document.getElementById("loginError");
    const submitButton = document.getElementById("loginButton");
    submitButton.disabled = true;
    errorElement.textContent = "";
    try {
        const email = document.getElementById("username").value.trim();
        const password = document.getElementById("password").value;
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        const { data: profile, error: profileError } = await supabase
            .from("profiles")
            .select("username,role")
            .eq("id", data.user.id)
            .single();
        if (profileError) throw profileError;
        currentUser = {
            id: data.user.id,
            user: profile.username || data.user.email,
            role: profile.role,
            email: data.user.email
        };
        document.getElementById("password").value = "";
        await iniciarAplicacionAutenticada();
    } catch (error) {
        errorElement.textContent = error.message;
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("logoutButton").addEventListener("click", cerrarSesion);
initializeApp();

function configurarAdministracionUsuarios() {
    const role = currentUserRole();
    const canManageUsers = ["admin", "nivel3"].includes(role);
    document.getElementById("menuUsuarios").classList.toggle("hidden", !canManageUsers);
    if (!canManageUsers) return;

    const engineerOption = document.getElementById("newUserEngineerOption");
    const adminOption = document.getElementById("newUserAdminOption");
    engineerOption.classList.toggle("hidden", role !== "admin");
    adminOption.classList.toggle("hidden", role !== "admin");
}

function configurarNavegacion() {
    document.querySelectorAll("[data-action]").forEach((button) => {
        button.addEventListener("click", () => abrirAccion(button.dataset.action));
    });

    document.getElementById("menuToggle").addEventListener("click", () => {
        const menu = document.getElementById("sideMenu");
        const collapsed = menu.classList.toggle("collapsed");
        document.getElementById("menuToggle").setAttribute("aria-expanded", String(!collapsed));
    });

    document.getElementById("menuAltaHorno").classList.toggle("hidden", !hasPermission("canAddHorno"));
    document.getElementById("menuAltaPerfiladora").classList.toggle("hidden", !hasPermission("canManagePerfiladoras"));
}

function abrirAccion(action) {
    if (action === "home") {
        cerrarAccion();
        return;
    }

    const permitted = {
        "alta-horno": hasPermission("canAddHorno"),
        "alta-perfiladora": hasPermission("canManagePerfiladoras"),
        usuarios: ["admin", "nivel3"].includes(currentUserRole()),
        eliminados: true
    };
    if (permitted[action] === false) {
        alert("No tienes permiso para abrir esta opción.");
        return;
    }

    document.getElementById("home").classList.add("hidden");
    document.getElementById("detalle").classList.add("hidden");
    document.getElementById("actionWorkspace").classList.remove("hidden");
    ["altaHornoPanel", "altaPerfiladoraPanel", "usuariosPanel", "eliminadosPanel"].forEach((id) => {
        document.getElementById(id).classList.add("hidden");
    });

    const panels = {
        "alta-horno": "altaHornoPanel",
        "alta-perfiladora": "altaPerfiladoraPanel",
        usuarios: "usuariosPanel",
        eliminados: "eliminadosPanel"
    };
    document.getElementById(panels[action]).classList.remove("hidden");
    document.querySelectorAll("[data-action]").forEach((button) => {
        button.classList.toggle("active", button.dataset.action === action);
    });
}

function cerrarAccion() {
    document.getElementById("actionWorkspace").classList.add("hidden");
    document.getElementById("detalle").classList.add("hidden");
    document.getElementById("home").classList.remove("hidden");
    document.querySelectorAll("[data-action]").forEach((button) => button.classList.remove("active"));
}

document.getElementById("createUserForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorElement = document.getElementById("createUserError");
    errorElement.textContent = "";

    const role = currentUserRole();
    const targetRole = document.getElementById("newUserRole").value;
    if (role !== "admin" && !["nivel1", "nivel2"].includes(targetRole)) {
        errorElement.textContent = "Los ingenieros solo pueden dar de alta técnicos y supervisores.";
        return;
    }

    try {
        const sessionResult = await supabase.auth.getSession();
        const accessToken = sessionResult.data.session?.access_token;
        if (!accessToken) throw new Error("La sesión expiró. Inicia sesión nuevamente.");

        const response = await fetch(`${SUPABASE_CONFIG.functionsUrl}/admin-create-user`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${accessToken}`,
                "Content-Type": "application/json",
                apikey: SUPABASE_CONFIG.anonKey
            },
            body: JSON.stringify({
                email: document.getElementById("newUserEmail").value.trim(),
                password: document.getElementById("newUserPassword").value,
                username: document.getElementById("newUserName").value.trim(),
                role: targetRole
            })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || `Error del servidor (${response.status}).`);

        document.getElementById("createUserForm").reset();
        alert(`Usuario ${ROLE_LABELS[targetRole]} dado de alta.`);
    } catch (error) {
        console.error(error);
        errorElement.textContent = error.message || "No se pudo dar de alta el usuario.";
    }
});
